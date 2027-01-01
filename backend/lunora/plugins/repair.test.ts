import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { createPluginGroupChat } from "../chat/group/functions";
import { createPluginSkill } from "../skills/create-skill";
import { createInstallRow, finishInstall, markNeedsRepair, recordCreated, recordIntent } from "./install-steps";
import { skillRowHash } from "./entry-hash";
import { DETACH_PER_CALL, repairRows } from "./repair";
import { markerFor } from "./logic";
import { ROOT_SHARD_KEY, runInShard } from "../lib/shard-context";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";
const HASH = "d".repeat(64);
const SLUG = "daily-brief";

describe("repair", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    it("links a child that was created before its link was written, and returns the install to installed", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:analyst", generation, installId, kind: "skill", userId: OWNER }),
        );

        // The crash: the skill is created with its marker, and the process dies before the link is written.
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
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
                }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

        expect(result).toEqual({ kept: [], linked: 1, missing: [], moreDropped: false, outdated: false, status: "installed" });

        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(link).toMatchObject({ itemId: skillId, state: "created" });
        expect(install).toMatchObject({ status: "installed" });
    });

    it("moves the generation on when it finishes a repair, so the action that stopped can write nothing more", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));
        await run(async (context) => await repairRows(context, OWNER, SLUG));

        // The stopped action wakes up and tries to finish: its generation is no longer the install's.
        await expect(run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }))).rejects.toThrow("STALE_LEASE");

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(install).toMatchObject({ generation: generation + 1, status: "installed" });
    });

    it("stays in needs-repair and names the entry when its child was never created", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:ghost", generation, installId, kind: "skill", userId: OWNER }),
        );
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

        expect(result).toEqual({ kept: [], linked: 0, missing: ["skill:ghost"], moreDropped: false, outdated: false, status: "needs-repair" });
    });

    it("refuses to repair an install that does not need it", async () => {
        await run(async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }));

        await expect(run(async (context) => await repairRows(context, OWNER, SLUG))).rejects.toThrow("still being installed");
    });

    it("refuses to run on the root shard or another person's shard, where every trigger and group would read as gone", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        for (const shard of [ROOT_SHARD_KEY, "someone-else"]) {
            await expect(runInShard(shard, async () => await run(async (context) => await repairRows(context, OWNER, SLUG)))).rejects.toThrow("owner's shard");
        }
    });

    it("sets the target version when finishing an update that was kept for repair", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { targetVersion: "1.1.0" }));
        await run(async (context) => await context.runMutation(finishInstall, { generation, installId }));

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        // The write is one conditional patch, which cannot remove a field: the target is set equal to the version, which reads as none.
        expect(install).toMatchObject({ status: "installed", targetVersion: "1.1.0", version: "1.1.0" });
    });

    it("sets the target version when repair finds nothing missing", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));
        await run(async (context) => await context.db.patch("pluginInstalls", installId, { partial: true, targetVersion: "1.1.0" }));
        await run(async (context) => await repairRows(context, OWNER, SLUG));

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        // The target version reads as none once it equals the version; a removal would replace the whole row, which cannot be conditional.
        // A finished repair has every child its file holds, so the partial mark from the interrupted update goes.
        expect(install).toMatchObject({ partial: false, status: "installed", targetVersion: "1.1.0", version: "1.1.0" });
    });

    it("loses to a claim made after its read, and writes nothing over it", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        await expect(
            run(async (context) => {
                // A concurrent uninstall claims the install between repair's read and its write.
                const { patchIf } = context.db;

                context.db.patchIf = async (...args: unknown[]) => {
                    await context.db.patch("pluginInstalls", installId, { generation: generation + 5, status: "uninstalling" });

                    return await patchIf.apply(context.db, args);
                };

                return await repairRows(context, OWNER, SLUG);
            }),
        ).rejects.toThrow("STALE_LEASE");
    });

    it("refuses an install that finished", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(finishInstall, { generation, installId }));

        await expect(run(async (context) => await repairRows(context, OWNER, SLUG))).rejects.toThrow("does not need repair");
    });

    it("repairs an install whose action died, once its lease has expired", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:ghost", generation, installId, kind: "skill", userId: OWNER }),
        );
        await run(async (context) => await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() - 1000 }));

        const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

        expect(result).toEqual({ kept: [], linked: 0, missing: ["skill:ghost"], moreDropped: false, outdated: false, status: "needs-repair" });
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            status: "needs-repair",
        });
    });

    it("puts a row whose child is gone back to intent, so it is created again", async () => {
        const { generation, installId } = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:gone", generation, installId, kind: "skill", userId: OWNER }),
        );

        // Rolled back: the link still says `created`, but no skill carries the marker.
        await run(async (context) => await context.runMutation(recordCreated, { generation, installId, intentId, itemId: "deleted-skill" }));
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

        expect(result).toEqual({ kept: [], linked: 0, missing: ["skill:gone"], moreDropped: false, outdated: false, status: "needs-repair" });

        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));

        expect(link).toMatchObject({ state: "intent" });
        expect(link?.itemId).toBeUndefined();
    });
    describe("an update that stopped part-way", () => {
        const ANALYST = { description: "Analyst", instructions: "Analyse.", name: "Analyst", slug: "analyst" };
        const REVISED = { ...ANALYST, instructions: "Analyse in detail." };

        const repairOnce = async () => await run(async (context) => await repairRows(context, OWNER, SLUG));

        /** An installed plugin with one skill, then a stopped update: pending hash set, lease expired. */
        const stoppedUpdate = async (skillWritten: boolean) => {
            const first = await run(
                async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
            );
            const { installId } = first;
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: await skillRowHash(ANALYST),
                        entryKey: "skill:analyst",
                        generation: first.generation,
                        installId,
                        kind: "skill",
                        userId: OWNER,
                    }),
            );
            const skillId = await run(
                async (context) =>
                    await context.runMutation(createPluginSkill, {
                        ...ANALYST,
                        isPremium: true,
                        plan: "premium",
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, "skill:analyst"),
                        source: { type: "plugin" as const, version: "1.0.0" },
                        userId: OWNER,
                    }),
            );

            await run(async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: skillId }));
            await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));

            // The update: the pending hash is set, the skill may or may not have been written, and the process stops.
            await run(async (context) => await context.db.patch("pluginItems", intentId, { pendingHash: await skillRowHash(REVISED) }));

            if (skillWritten) {
                await run(async (context) => await context.db.patch("skills", skillId, { instructions: REVISED.instructions }));
            }

            await run(
                async (context) =>
                    await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() - 1000, status: "updating", targetVersion: "1.1.0" }),
            );

            return { installId, intentId };
        };

        it("records a child whose write finished, and returns the install at its old version so the update runs again", async () => {
            const { installId, intentId } = await stoppedUpdate(true);

            const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

            expect(result).toEqual({ kept: [], linked: 1, missing: [], moreDropped: false, outdated: true, status: "installed" });

            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
            const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

            expect(link).toMatchObject({ contentHash: await skillRowHash(REVISED), pendingHash: "" });
            expect(install).toMatchObject({ contentHash: HASH, status: "installed", version: "1.0.0" });
            expect(install).toMatchObject({ partial: true, targetVersion: "1.0.0", version: "1.0.0" });
        });

        it("sends a linked child deleted during the stopped update back to an intent, for a plain repair to make again", async () => {
            const { installId } = await stoppedUpdate(true);

            const goneId = await run(
                async (context) =>
                    await context.db.insert("pluginItems", {
                        contentHash: HASH,
                        createdAt: Date.now(),
                        entryKey: "skill:gone",
                        installId,
                        itemId: "skill-that-was-deleted",
                        kind: "skill",
                        state: "created",
                        userId: OWNER,
                    }),
            );

            const result = await run(async (context) => await repairRows(context, OWNER, SLUG));
            const gone = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: goneId } }));
            const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

            expect(result).toMatchObject({ missing: ["skill:gone"], status: "needs-repair" });
            expect(gone).toMatchObject({ state: "intent" });
            expect(install).toMatchObject({ status: "needs-repair", version: "1.0.0" });
        });

        it("sends a child the owner deleted while its update was pending back to an intent, instead of finishing installed", async () => {
            const { installId, intentId } = await stoppedUpdate(false);

            await run(async (context) => {
                const skill = await context.db.skills.findFirst({ where: { pluginMarker: markerFor(installId, "skill:analyst") } });

                await context.db.delete("skills", skill._id);
            });

            const result = await run(async (context) => await repairRows(context, OWNER, SLUG));
            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
            const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

            expect(result).toMatchObject({ missing: ["skill:analyst"], status: "needs-repair" });
            expect(link).toMatchObject({ state: "intent" });
            expect(link.pendingHash).toBeUndefined();
            expect(install).toMatchObject({ status: "needs-repair" });
        });

        it("drops the intent of a new child the update never made, and keeps the install at its old version", async () => {
            const { installId } = await stoppedUpdate(true);

            await run(
                async (context) =>
                    await context.db.insert("pluginItems", {
                        contentHash: HASH,
                        createdAt: Date.now(),
                        entryKey: "skill:new",
                        installId,
                        kind: "skill",
                        state: "intent",
                        userId: OWNER,
                    }),
            );

            await run(async (context) => await repairRows(context, OWNER, SLUG));

            const rows = await run(async (context) => {
                const { page } = await context.db.pluginItems.findMany({ where: { installId } });

                return page;
            });

            expect(rows.map((row: { entryKey: string }) => row.entryKey)).toEqual(["skill:analyst"]);
        });

        it("settles a child the person edited after a stopped update: the stale pending hash goes, the child reads as edited, and repair is not stuck", async () => {
            const { installId, intentId } = await stoppedUpdate(false);

            // The person edited the skill: it matches neither the old nor the new content.
            await run(async (context) => {
                const skill = await context.db.skills.findFirst({ where: { pluginMarker: markerFor(installId, "skill:analyst") } });

                await context.db.patch("skills", skill._id, { instructions: "Edited by hand." });
            });

            const first = await repairOnce();
            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { pluginMarker: markerFor(installId, "skill:analyst") } }));

            expect(first).toMatchObject({ missing: [], status: "installed" });
            expect(link).toMatchObject({ contentHash: await skillRowHash(ANALYST), pendingHash: "" });
            // The installed hash no longer matches the live row, so the next update keeps it as edited.
            expect(await skillRowHash(skill)).not.toBe(link.contentHash);
            expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
                status: "installed",
                version: "1.0.0",
            });
        });

        it("puts back the history row of a rewrite whose content patch survived, when repair adopts the new content", async () => {
            const { installId } = await stoppedUpdate(true);

            await repairOnce();

            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { pluginMarker: markerFor(installId, "skill:analyst") } }));
            const history = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId: skill._id } }));
            const newest = history.page.toSorted((a: { version: number }, b: { version: number }) => b.version - a.version)[0];

            expect(newest).toMatchObject({ changeType: "plugin-update", instructions: REVISED.instructions });
            expect(skill.currentVersion).toBe(newest.version);
        });

        it("clears a pending hash whose write never happened", async () => {
            const { intentId } = await stoppedUpdate(false);

            const result = await run(async (context) => await repairRows(context, OWNER, SLUG));

            expect(result).toEqual({ kept: [], linked: 1, missing: [], moreDropped: false, outdated: true, status: "installed" });

            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));

            expect(link).toMatchObject({ contentHash: await skillRowHash(ANALYST), pendingHash: "" });
        });

        it("refuses to repair while the update's lease is still live", async () => {
            const { installId } = await stoppedUpdate(true);

            await run(async (context) => await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() + 60_000 }));

            await expect(run(async (context) => await repairRows(context, OWNER, SLUG))).rejects.toThrow("still running");
        });
    });

    describe("children the file no longer holds", () => {
        const install = async () =>
            await run(async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }));

        const linkedSkill = async (first: { generation: number; installId: string }, key: string) => {
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: HASH,
                        entryKey: key,
                        generation: first.generation,
                        installId: first.installId,
                        kind: "skill",
                        userId: OWNER,
                    }),
            );
            const skillId = await run(
                async (context) =>
                    await context.runMutation(createPluginSkill, {
                        description: key,
                        instructions: key,
                        isPremium: true,
                        name: key,
                        plan: "premium",
                        pluginInstallId: first.installId,
                        pluginMarker: markerFor(first.installId, key),
                        slug: key.replace(":", "-"),
                        source: { type: "plugin" as const, version: "1.0.0" },
                        userId: OWNER,
                    }),
            );

            await run(
                async (context) =>
                    await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: skillId }),
            );

            return skillId;
        };

        const linkKeys = async (installId: string) => {
            const { page } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));

            return page.map((row: { entryKey: string }) => row.entryKey);
        };

        it("detaches a dropped child even when the update kept its version", async () => {
            const first = await install();

            await linkedSkill(first, "skill:keep");

            const droppedId = await linkedSkill(first, "skill:drop");

            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

            // The detach takes a call of its own; the next one links and finishes.
            const detached = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set(["skill:keep"])));
            const result = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set(["skill:keep"])));

            expect(detached).toMatchObject({ kept: ["skill:drop"], moreDropped: true, status: "needs-repair" });
            expect(result).toMatchObject({ kept: [], moreDropped: false, status: "installed" });
            expect(await linkKeys(first.installId)).toEqual(["skill:keep"]);
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: droppedId } }))).toMatchObject({ pluginMarker: "" });
        });

        it("drops the link of a dropped group chat whose thread is gone, instead of asking for it again", async () => {
            const first = await install();
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: HASH,
                        entryKey: "group:old",
                        generation: first.generation,
                        installId: first.installId,
                        kind: "group",
                        userId: OWNER,
                    }),
            );

            await run(
                async (context) =>
                    await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: "gone-thread" }),
            );
            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

            await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));
            const result = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));

            expect(result).toMatchObject({ missing: [], status: "installed" });
            expect(await linkKeys(first.installId)).toEqual([]);
        });

        it("is partial while a dropped group chat's thread still exists, since the install still holds a group the file lacks", async () => {
            const first = await install();
            const keepId = await linkedSkill(first, "skill:keep");
            const otherId = await linkedSkill(first, "skill:other");
            const { threadId } = await run(
                async (context) =>
                    await context.runMutation(createPluginGroupChat, {
                        mode: "round-robin",
                        model: "claude-haiku-5-5",
                        plan: "premium",
                        pluginInstallId: first.installId,
                        pluginMarker: markerFor(first.installId, "group:old"),
                        skillIds: [keepId, otherId],
                        title: "Old panel",
                        userId: OWNER,
                    }),
            );
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: HASH,
                        entryKey: "group:old",
                        generation: first.generation,
                        installId: first.installId,
                        kind: "group",
                        userId: OWNER,
                    }),
            );

            await run(
                async (context) =>
                    await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: threadId }),
            );
            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

            const file = new Map([
                ["skill:keep", HASH],
                ["skill:other", HASH],
            ]);
            const result = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set(file.keys()), file));

            expect(result).toMatchObject({ status: "installed" });
            expect(await linkKeys(first.installId)).toContain("group:old");
            expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } }))).toMatchObject({
                partial: true,
            });
        });

        it("is partial when the person edited a linked child, though the link still holds the file's hash", async () => {
            const first = await install();
            const skillId = await linkedSkill(first, "skill:keep");
            const live = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
            const fileHash = await skillRowHash(live);

            await run(async (context) => {
                const link = await context.db.pluginItems.findFirst({ where: { installId: first.installId } });

                await context.db.patch("pluginItems", link._id, { contentHash: fileHash });
            });
            await run(async (context) => await context.db.patch("skills", skillId, { instructions: "The person's own edit." }));
            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

            const file = new Map([["skill:keep", fileHash]]);
            const result = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set(file.keys()), file));

            expect(result).toMatchObject({ outdated: true, status: "installed" });
            expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } }))).toMatchObject({
                partial: true,
            });
        });

        it("releases a dropped trigger before its link goes, so a failed call leaves both for the next one", async () => {
            const first = await install();
            const key = "trigger:0";
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: HASH,
                        entryKey: key,
                        generation: first.generation,
                        installId: first.installId,
                        kind: "trigger",
                        userId: OWNER,
                    }),
            );
            const triggerId = await run(
                async (context) =>
                    await context.db.insert("triggers", {
                        createdAt: 1,
                        cronExpression: "0 9 * * *",
                        enabled: true,
                        model: "claude-haiku-5-5",
                        name: "Daily summary",
                        pluginInstallId: first.installId,
                        pluginMarker: markerFor(first.installId, key),
                        type: "schedule",
                        updatedAt: 1,
                        userId: OWNER,
                    }),
            );
            const link = async () => await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
            const trigger = async () => await run(async (context) => await context.db.get("triggers", triggerId));

            await run(
                async (context) =>
                    await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: triggerId }),
            );
            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));
            // The owner gave it an agent on their computer since.
            await run(async (context) => {
                const deviceId = await context.db.insert("devices", { createdAt: 1, name: "Laptop", userId: OWNER });
                const computerAgent = { agentKey: "claude", agentLabel: "Claude Code", deviceId, deviceName: "Laptop", folderId: "f1", folderLabel: "neore" };

                await context.db.patch("triggers", triggerId, { computerAgent });
            });

            await expect(
                run(async (context) => {
                    await repairRows(context, OWNER, SLUG, new Set<string>());

                    throw new Error("later write failed");
                }),
            ).rejects.toThrow("later write failed");

            // The trigger is the plugin's again, and its link is there for the next call to find.
            expect(await trigger()).toMatchObject({ enabled: true, pluginMarker: markerFor(first.installId, key) });
            expect(await link()).not.toBeNull();

            const one = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));

            expect(one).toMatchObject({ kept: [key], moreDropped: true });
            // What came before starts nothing on the computer any more.
            expect(await trigger()).toMatchObject({ computerFrom: expect.any(Number), enabled: false, pluginMarker: "" });

            const two = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));
            const three = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));

            expect(two).toMatchObject({ kept: [], moreDropped: true });
            expect(three).toMatchObject({ kept: [], moreDropped: false, status: "installed" });
            expect(await link()).toBeNull();
        });

        it("handles a bounded number of dropped children per call and says when more remain", async () => {
            const first = await install();

            for (let index = 0; index < DETACH_PER_CALL + 2; index += 1) {
                await linkedSkill(first, `skill:s${String(index)}`);
            }

            await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

            const one = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));

            expect(one).toMatchObject({ moreDropped: true, status: "needs-repair" });
            expect(one.kept).toHaveLength(DETACH_PER_CALL);

            const two = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));
            const three = await run(async (context) => await repairRows(context, OWNER, SLUG, new Set<string>()));

            // A call that detached anything ends there, so the last two children are followed by a call that finishes.
            expect(two).toMatchObject({ moreDropped: true, status: "needs-repair" });
            expect(two.kept).toHaveLength(2);
            expect(three).toMatchObject({ kept: [], moreDropped: false, status: "installed" });
        });
    });
});
