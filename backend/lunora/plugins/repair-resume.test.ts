import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { removeImportedItem } from "../skills/bundle";
import { createPluginSkill } from "../skills/create-skill";
import { createInstallRow, markNeedsRepair, recordCreated, recordIntent } from "./install-steps";
import { ROOT_SHARD_KEY, runInShard } from "../lib/shard-context";
import { skillRowHash } from "./entry-hash";
import { LEASE_MS, markerFor } from "./logic";
import { beginRepairRows } from "./repair-resume";

const OWNER = "owner-a";
const SLUG = "daily-brief";
const HASH = "c".repeat(64);

describe("repair: taking over a stopped install", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        // The registry is lazy: a function is registered only once its module has been evaluated.
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        vi.useRealTimers();
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    it("returns a missing child with its intent row, and bumps the generation so the old action stops", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:ghost",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH));

        expect(begun.status).toBe("needs-repair");
        expect(begun.missing).toEqual([{ entryKey: "skill:ghost", intentId, kind: "skill" }]);
        expect(begun.generation).toBe(first.generation + 1);

        await expect(
            run(
                async (context) =>
                    await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: "x" }),
            ),
        ).rejects.toThrow("STALE_LEASE");
    });

    it("takes over an install that crashed mid-install, whose lease ran out, and returns its missing child", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:ghost",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );

        // The crash: the install action dies, the row stays `installing`, and its lease runs out.
        await run(async (context) => await context.db.patch("pluginInstalls", first.installId, { leaseUntil: Date.now() - 1000 }));

        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH));
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } }));

        expect(begun.status).toBe("needs-repair");
        expect(begun.missing).toEqual([{ entryKey: "skill:ghost", intentId, kind: "skill" }]);
        expect(install).toMatchObject({ generation: begun.generation, status: "installing" });
    });

    it("finishes with nothing missing when every child exists", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Analyse.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH));

        expect(begun).toMatchObject({ linked: 1, missing: [], status: "installed" });
        expect(intentId).toBeTruthy();
    });

    it("completes the stats, owner row and first history of a skill it adopts by marker", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );

        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Analyse.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        // The create stopped after the skill row: none of its bookkeeping rows exist.
        await run(async (context) => {
            const history = await context.db.skillHistory.findMany({ where: { skillId } });
            const owners = await context.db.userSkills.findMany({ where: { skillId } });
            const stats = await context.db.skillStats.findMany({ where: { skillId } });

            for (const row of history.page) {
                await context.db.delete("skillHistory", row._id);
            }

            for (const row of owners.page) {
                await context.db.delete("userSkills", row._id);
            }

            for (const row of stats.page) {
                await context.db.delete("skillStats", row._id);
            }
        });
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));
        await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH));

        const rows = await run(async (context) => {
            const history = await context.db.skillHistory.findMany({ where: { skillId } });
            const owner = await context.db.userSkills.findMany({ where: { skillId, userId: OWNER } });
            const stats = await context.db.skillStats.findMany({ where: { skillId } });

            return { history: history.page, owner: owner.page, stats: stats.page };
        });

        expect(rows.history).toHaveLength(1);
        expect(rows.owner).toMatchObject([{ enabled: false }]);
        expect(rows.stats).toHaveLength(1);
    });

    it("gives an entry the install never reached its own intent row, and holds the install while the action creates it", async () => {
        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const entries = [{ contentHash: HASH, entryKey: "skill:late", kind: "skill" as const }];
        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH, entries));

        expect(begun.missing).toMatchObject([{ entryKey: "skill:late", kind: "skill" }]);

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } }));

        expect(install).toMatchObject({ generation: first.generation + 1, status: "installing" });
        expect(install?.leaseUntil).toBe(1_000_000 + LEASE_MS);

        // A second repair (or an uninstall) cannot start while this one holds the lease.
        await expect(run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH, entries))).rejects.toThrow("still being installed");
    });

    it("returns the ids of the skills already linked, so a missing group can use them", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Analyse.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: skillId }),
        );
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const entries = [{ contentHash: HASH, entryKey: "group:1", kind: "group" as const }];
        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH, entries));

        expect(begun.existing).toEqual([{ entryKey: "skill:analyst", itemId: skillId }]);
        expect(begun.missing).toMatchObject([{ entryKey: "group:1", kind: "group" }]);
    });

    it("accepts the new file for an update that stopped, whose stored hash is still the old file's", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.db.patch("pluginInstalls", first.installId, { leaseUntil: Date.now() - 1000, status: "updating", targetVersion: "1.1.0" }),
        );

        const entries = [{ contentHash: HASH, entryKey: "skill:extra", kind: "skill" as const }];
        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, "e".repeat(64), entries));
        const { page } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId: first.installId } }));

        expect(begun.status).toBe("installed");
        // The new file was not checked against the install, so its entries add no rows.
        expect(page).toStrictEqual([]);
    });

    it("does not hand out children to create in the call that settles a stopped update", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:ghost",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        // The skill was linked, then deleted while the update was stopped.
        await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId: first.installId } });

            await context.db.patch("pluginItems", page[0]._id, { itemId: "gone", state: "created" });
        });
        await run(
            async (context) =>
                await context.db.patch("pluginInstalls", first.installId, { leaseUntil: Date.now() - 1000, status: "updating", targetVersion: "1.1.0" }),
        );

        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, "e".repeat(64)));
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } }));

        expect(begun.missing).toEqual([]);
        expect(begun.unresolved).toEqual(["skill:ghost"]);
        expect(begun.status).toBe("needs-repair");
        expect(install).toMatchObject({ status: "needs-repair", version: "1.0.0" });
    });

    it("refuses another file for an install that is not updating", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        await expect(run(async (context) => await beginRepairRows(context, OWNER, SLUG, "e".repeat(64)))).rejects.toThrow("not the file");
    });

    it("refuses to begin on the root shard or another person's shard", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        for (const shard of [ROOT_SHARD_KEY, "someone-else"]) {
            await expect(runInShard(shard, async () => await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH)))).rejects.toThrow(
                "owner's shard",
            );
        }
    });

    it("clears a pending hash that matches neither the installed nor the new content, so it no longer holds the install", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Edited by hand.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordCreated, { generation: first.generation, installId: first.installId, intentId, itemId: skillId }),
        );
        await run(async (context) => await context.db.patch("pluginItems", intentId, { pendingHash: "f".repeat(64) }));
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const entries = [{ contentHash: HASH, entryKey: "skill:late", kind: "skill" as const }];
        const begun = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH, entries));

        expect(begun.missing).toMatchObject([{ entryKey: "skill:late" }]);
        expect(begun.unresolved).toEqual([]);
        expect(await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }))).toMatchObject({ pendingHash: "" });
    });

    it("keeps a child when the install's generation moved on before the rollback's delete ran", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Analyse.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        // A repair takes the install over after the old action began its rollback.
        await run(async (context) => await context.db.patch("pluginInstalls", first.installId, { generation: first.generation + 1 }));

        const outcome = await run(
            async (context) =>
                await context.runMutation(removeImportedItem, {
                    id: skillId,
                    kind: "skill",
                    lease: { generation: first.generation, installId: first.installId },
                    userId: OWNER,
                }),
        );

        expect(outcome).toEqual({ kept: true, leaseLost: true });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toBeTruthy();
    });

    it("returns the generation its own step ended at, not one an update claimed right after", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );

        await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId: first.installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Analyst",
                    instructions: "Analyse.",
                    isPremium: true,
                    name: "Analyst",
                    plan: "premium",
                    pluginInstallId: first.installId,
                    pluginMarker: markerFor(first.installId, "skill:analyst"),
                    slug: "analyst",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId: first.installId }));

        const begun = await run(async (context) => {
            const { patchIf } = context.db;

            // Another operation claims the install right after repair's own step ended it.
            context.db.patchIf = async (table: string, id: string, options: any) => {
                const outcome = await patchIf.call(context.db, table, id, options);

                if (table === "pluginInstalls" && options.patch.status === "installed") {
                    await context.db.patch("pluginInstalls", id, { generation: first.generation + 10, status: "updating" });
                }

                return outcome;
            };

            try {
                return await beginRepairRows(context, OWNER, SLUG, HASH);
            } finally {
                Object.assign(context.db, { patchIf });
            }
        });

        expect(begun).toMatchObject({ status: "installed" });
        expect(begun.generation).toBe(first.generation + 2);
    });

    it("claims the lease before it writes any link, so a marker that lands in between refuses and leaves the pending hash for a later repair", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: HASH,
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        const revised = { description: "Analyst", instructions: "Analyse in detail.", name: "Analyst", slug: "analyst" };
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    ...revised,
                    isPremium: true,
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:analyst"),
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: skillId }));
        // A stopped update that rewrote the skill: the live content is the pending hash's.
        await run(
            async (context) => await context.db.patch("pluginItems", intentId, { contentHash: "a".repeat(64), pendingHash: await skillRowHash(revised) }),
        );
        await run(async (context) => await context.runMutation(markNeedsRepair, { generation: first.generation, installId }));

        const linkWrites: string[] = [];
        let claimed = false;

        await expect(
            run(async (context) => {
                const { delete: remove, insert, patch, patchIf } = context.db;
                const spy =
                    (name: string, function_: (...arguments_: any[]) => Promise<any>) =>
                    async (table: string, ...rest: any[]) => {
                        if (table === "pluginItems" && !claimed) {
                            linkWrites.push(name);
                        }

                        return await function_.call(context.db, table, ...rest);
                    };

                context.db.delete = spy("delete", remove);
                context.db.insert = spy("insert", insert);
                context.db.patch = spy("patch", patch);
                // The merge's marker lands right after the claim wrote its lease.
                context.db.patchIf = async (table: string, id: string, options: any) => {
                    const outcome = await patchIf.call(context.db, table, id, options);

                    if (table === "pluginInstalls" && options.patch.status === "installing") {
                        claimed = true;
                        await insert.call(context.db, "accountMoves", { createdAt: Date.now(), kind: "merging", userId: OWNER });
                    }

                    return outcome;
                };

                try {
                    return await beginRepairRows(context, OWNER, SLUG, HASH);
                } finally {
                    Object.assign(context.db, { delete: remove, insert, patch, patchIf });
                }
            }),
        ).rejects.toThrow("being merged");

        expect(linkWrites).toEqual([]);

        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(link).toMatchObject({ contentHash: "a".repeat(64), pendingHash: await skillRowHash(revised) });
        expect(install).toMatchObject({ status: "needs-repair" });

        // The merge is over: a later repair recovers the revision.
        await run(async (context) => {
            const { page } = await context.db.accountMoves.findMany({});

            for (const row of page) {
                await context.db.delete("accountMoves", row._id);
            }
        });

        const later = await run(async (context) => await beginRepairRows(context, OWNER, SLUG, HASH));

        expect(later.status).toBe("installed");
        expect(await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }))).toMatchObject({
            contentHash: await skillRowHash(revised),
            pendingHash: "",
        });
    });
});
