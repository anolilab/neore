import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ROOT_SHARD_KEY, runInShard } from "../lib/shard-context";
import schema from "../schema";
import { removeImportedItem } from "../skills/bundle";
import { skillRowHash } from "./entry-hash";
import { LEASE_MS } from "./logic";
import { createInstallRow, deleteInstall, finishInstall, markNeedsRepair, recordCreated, recordIntent } from "./install-steps";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const bindFailure = vi.hoisted(() => {
    return { fail: false };
});

vi.mock("./install-slots", async (importOriginal) => {
    const original = await importOriginal<typeof import("./install-slots")>();

    return {
        ...original,
        bindInstallSlot: async (...args: Parameters<typeof original.bindInstallSlot>) => {
            if (bindFailure.fail) {
                throw new Error("bind failed");
            }

            return await original.bindInstallSlot(...args);
        },
    };
});

const OWNER = "owner-a";
const HASH = "b".repeat(64);

const installRow = { contentHash: HASH, generation: 1, installedAt: 0, pluginSlug: "daily-brief", status: "installed", updatedAt: 0, version: "1.0.0" };
const start = { contentHash: HASH, pluginSlug: "daily-brief", userId: OWNER, version: "1.0.0" };

describe("install steps", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    it("refuses a second install of the same plugin for the same person", async () => {
        await run(async (context) => await context.runMutation(createInstallRow, start));

        await expect(run(async (context) => await context.runMutation(createInstallRow, start))).rejects.toThrow("already installed");
    });

    it("holds one install per person and plugin in a slot row the database keeps unique", async () => {
        const { installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        const slot = { createdAt: 0, installId: "x", pluginSlug: "daily-brief" };
        const { page } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));

        expect(page).toHaveLength(1);
        expect(page[0]).toMatchObject({ installId, pluginSlug: "daily-brief", userId: OWNER });
        await expect(run(async (context) => await context.db.insert("pluginInstallSlots", { ...slot, userId: OWNER }))).rejects.toMatchObject({
            kind: "unique",
        });
        await run(async (context) => await context.db.insert("pluginInstallSlots", { ...slot, userId: "owner-b" }));
    });

    it("lets a reinstall through a slot that names an install that is gone", async () => {
        await run(async (context) => await context.db.insert("pluginInstalls", { ...installRow, userId: OWNER }));
        const installs = await run(async (context) => await context.db.pluginInstalls.findMany({}));

        await run(
            async (context) =>
                await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: installs.page[0]._id, pluginSlug: "daily-brief", userId: OWNER }),
        );
        await run(async (context) => await context.db.delete("pluginInstalls", installs.page[0]._id));
        // The slot names an install that is gone: a leftover, so a reinstall goes through.
        await run(async (context) => await context.runMutation(createInstallRow, start));

        const { page } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));

        expect(page).toHaveLength(1);
    });

    it("refuses while a slot of an unfinished create is younger than the lease, and takes it over once older", async () => {
        await run(async (context) => await context.db.insert("pluginInstallSlots", { createdAt: Date.now(), pluginSlug: "daily-brief", userId: OWNER }));

        await expect(run(async (context) => await context.runMutation(createInstallRow, start))).rejects.toThrow("already installed");

        await run(async (context) => {
            const { page } = await context.db.pluginInstallSlots.findMany({});

            await context.db.patch("pluginInstallSlots", page[0]._id, { createdAt: 0 });
        });

        const created = await run(async (context) => await context.runMutation(createInstallRow, start));
        const { page } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));

        expect(page).toHaveLength(1);
        expect(page[0].installId).toBe(created.installId);
    });

    it("leaves neither an install nor a slot when binding the slot fails, so a retry installs", async () => {
        bindFailure.fail = true;

        try {
            await expect(run(async (context) => await context.runMutation(createInstallRow, start))).rejects.toThrow("bind failed");
        } finally {
            bindFailure.fail = false;
        }

        const { page: slots } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));
        const { page: installs } = await run(async (context) => await context.db.pluginInstalls.findMany({}));

        expect(slots).toHaveLength(0);
        expect(installs).toHaveLength(0);
        await expect(run(async (context) => await context.runMutation(createInstallRow, start))).resolves.toMatchObject({ generation: 1 });
    });

    it("sets the lease from the time of the call", async () => {
        const startedAt = 1_800_000_000_000;
        const later = startedAt + 120_000;

        vi.useFakeTimers({ now: startedAt, toFake: ["Date"] });

        let created: { installId: string };

        try {
            // The action prepared for a while before it claimed the lease. The harness begins a composed call at the start of the `run` it
            // is in, so the time moves before it; the shard begins it at the call (`lib/shard-clock.guard.test.ts`).
            vi.setSystemTime(later);

            created = await run(async (context) => await context.runMutation(createInstallRow, start));
        } finally {
            vi.useRealTimers();
        }

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: created.installId } }));

        expect(install.leaseUntil).toBe(later + LEASE_MS);
    });

    it("deletes the slot with the install on a rollback", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        await run(async (context) => await context.runMutation(deleteInstall, { generation, installId }));

        const { page } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));

        expect(page).toHaveLength(0);
    });

    it("keeps a child when the rollback that deletes it no longer holds the install", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));
        const skillId = await run(
            async (context) =>
                await context.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "Kept",
                    slug: "kept",
                    source: { type: "editor" },
                    userId: OWNER,
                }),
        );

        const outcome = await run(
            async (context) =>
                await context.runMutation(removeImportedItem, { id: skillId, kind: "skill", lease: { generation: generation + 1, installId }, userId: OWNER }),
        );
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(outcome).toStrictEqual({ kept: true, leaseLost: true });
        expect(skill).not.toBeNull();
    });

    describe("a plugin rollback of a skill", () => {
        const created = async () => {
            const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));
            const row = { description: "d", instructions: "i", name: "Mine", slug: "mine", source: { type: "editor" as const }, userId: OWNER };
            const skillId = await run(async (context) => await context.db.insert("skills", row));

            return { expectedHash: await skillRowHash(row), generation, installId, skillId };
        };
        const rollBack = async (made: Awaited<ReturnType<typeof created>>) =>
            await run(
                async (context) =>
                    await context.runMutation(removeImportedItem, {
                        expectedHash: made.expectedHash,
                        id: made.skillId,
                        kind: "skill",
                        lease: { generation: made.generation, installId: made.installId },
                        userId: OWNER,
                    }),
            );

        it("removes a skill that is still what the install created", async () => {
            const made = await created();

            expect(await rollBack(made)).toStrictEqual({ kept: false });
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: made.skillId } }))).toBeNull();
        });

        it("keeps a skill the owner edited meanwhile", async () => {
            const made = await created();

            await run(async (context) => await context.db.patch("skills", made.skillId, { instructions: "Edited in another tab." }));

            expect(await rollBack(made)).toStrictEqual({ kept: true });
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: made.skillId } }))).not.toBeNull();
        });

        it("keeps a skill the owner shared meanwhile", async () => {
            const made = await created();

            await run(async (context) => await context.db.patch("skills", made.skillId, { visibility: "public" }));

            expect(await rollBack(made)).toStrictEqual({ kept: true });
        });
    });

    it("refuses to start an install on the root shard or another person's shard", async () => {
        for (const shard of [ROOT_SHARD_KEY, "someone-else"]) {
            await expect(runInShard(shard, async () => await run(async (context) => await context.runMutation(createInstallRow, start)))).rejects.toThrow(
                "owner's shard",
            );
        }
    });

    it("links each child from intent to created, then finishes the install", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:1", generation, installId, kind: "skill", userId: OWNER }),
        );

        await run(async (context) => await context.runMutation(recordCreated, { generation, installId, intentId, itemId: "skill-row-1" }));
        await run(async (context) => await context.runMutation(finishInstall, { generation, installId }));

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));
        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));

        expect(install).toMatchObject({ generation, status: "installed" });
        expect(link).toMatchObject({ itemId: "skill-row-1", state: "created" });
    });

    it("writes nothing from a stale generation", async () => {
        const { installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        await expect(
            run(
                async (context) =>
                    await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:1", generation: 2, installId, kind: "skill", userId: OWNER }),
            ),
        ).rejects.toThrow("STALE_LEASE");

        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page;
        });

        expect(links).toHaveLength(0);
    });

    it("keeps the rows and marks the install for repair", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        await run(async (context) => await context.runMutation(markNeedsRepair, { generation, installId }));

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(install).toMatchObject({ status: "needs-repair" });
    });

    it("rolls back: the links and the install are removed", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        await run(
            async (context) =>
                await context.runMutation(recordIntent, { contentHash: HASH, entryKey: "skill:1", generation, installId, kind: "skill", userId: OWNER }),
        );
        await run(async (context) => await context.runMutation(deleteInstall, { generation, installId }));

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));
        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page;
        });

        expect(install).toBeNull();
        expect(links).toHaveLength(0);
    });

    it("finishInstall releases the lease, so a merge does not wait on a finished install", async () => {
        const { generation, installId } = await run(async (context) => await context.runMutation(createInstallRow, start));

        const created = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(created.leaseUntil).toBeGreaterThan(Date.now());

        await run(async (context) => await context.runMutation(finishInstall, { generation, installId }));

        const row = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(row.status).toBe("installed");
        expect(row.leaseUntil).toBeLessThanOrEqual(Date.now());
    });
});
