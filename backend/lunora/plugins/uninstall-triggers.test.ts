import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createPluginTrigger, purgeTriggerExecutions, TRIGGER_RUN_BATCH } from "../triggers/functions";
import { triggerRowHash } from "./entry-hash";
import { createInstallRow, finishInstall, recordCreated, recordIntent } from "./install-steps";
import { markerFor } from "./logic";
import { finishUninstallRows, TRIGGERS_PER_CALL, uninstallRows } from "./uninstall";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

// The route table is `.global()` (D1), which the harness cannot store: the deletes are recorded instead.
const routeDeletes = vi.hoisted(() => [] as string[]);

vi.mock("../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-routes")>()),
        deleteShardRoute: async (_context: unknown, kind: string, value: string) => {
            routeDeletes.push(`${kind}:${value}`);
        },
        setShardRoute: async () => undefined,
    };
});

const slotFailure = vi.hoisted(() => {
    return { fail: false };
});

vi.mock("./install-slots", async (importOriginal) => {
    const original = await importOriginal<typeof import("./install-slots")>();

    return {
        ...original,
        releaseInstallSlot: async (...args: Parameters<typeof original.releaseInstallSlot>) => {
            if (slotFailure.fail) {
                throw new Error("slot release failed");
            }

            return await original.releaseInstallSlot(...args);
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const OWNER = "owner-a";
const SLUG = "daily-brief";
const HASH = "e".repeat(64);

const scheduled = (index: number) => {
    return { cronExpression: "0 9 * * *", model: "claude-haiku-5-5", name: `Daily ${String(index)}`, type: "schedule" as const };
};

describe("uninstall of triggers", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        routeDeletes.length = 0;
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    /** An installed plugin with `count` schedule triggers, each linked at the hash of its content. */
    const installed = async (count: number) => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const triggerIds: string[] = [];

        for (let index = 0; index < count; index += 1) {
            const key = `trigger:${String(index)}`;
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: await triggerRowHash(scheduled(index)),
                        entryKey: key,
                        generation: first.generation,
                        installId,
                        kind: "trigger",
                        userId: OWNER,
                    }),
            );
            const created = await run(
                async (context) =>
                    await context.runMutation(createPluginTrigger, {
                        ...scheduled(index),
                        plan: "premium",
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, key),
                        userId: OWNER,
                    }),
            );

            await run(
                async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: created.triggerId }),
            );
            await run(async (context) => await context.db.patch("triggers", created.triggerId, { enabled: true }));
            triggerIds.push(created.triggerId);
        }

        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));

        return { installId, triggerIds };
    };

    const addRuns = async (triggerId: string, count: number) => {
        for (let index = 0; index < count; index += 1) {
            await run(async (context) => await context.db.insert("triggerExecutions", { startedAt: 1000 + index, status: "completed", triggerId }));
        }
    };

    /** Calls finish until it says it is done, as the action does. */
    const finishAll = async (installId: string, generation: number) => {
        const kept: string[] = [];
        let removed = 0;
        let calls = 0;

        for (let call = 0; call < 20; call += 1) {
            const finished = await run(async (context) => await finishUninstallRows(context, installId, generation, { pendingSkills: [], settled: call > 0 }));

            calls += 1;
            kept.push(...finished.kept);
            removed += finished.removed;

            if (!finished.hasMore) {
                break;
            }
        }

        return { calls, kept, removed };
    };

    it("deletes an unedited trigger with its runs and its webhook route", async () => {
        const { triggerIds } = await installed(1);
        const [triggerId] = triggerIds;

        await addRuns(triggerId!, 3);

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        // Begin only switches it off.
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }))).toMatchObject({ enabled: false });

        const result = await finishAll(begun.installId, begun.generation);

        expect(result).toMatchObject({ kept: [], removed: 1 });
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }))).toBeNull();

        const { page: runs } = await run(async (context) => await context.db.triggerExecutions.findMany({ where: { triggerId } }));

        expect(runs).toHaveLength(0);
        expect(routeDeletes).toEqual([`trigger:${triggerId}`]);
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: begun.installId } }))).toBeNull();
    });

    it("ends what a trigger with an agent on the person's computer has not begun there, as switching it off does", async () => {
        const { installId, triggerIds } = await installed(1);
        const [triggerId] = triggerIds;
        const deviceId = await run(async (context) => await context.db.insert("devices", { createdAt: 1, name: "Laptop", userId: OWNER }));
        const computerAgent = { agentKey: "claude", agentLabel: "Claude Code", deviceId, deviceName: "Laptop", folderId: "f1", folderLabel: "neore" };

        await run(async (context) => await context.db.patch("triggers", triggerId, { computerAgent }));

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        const read = async () => await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }));
        const trigger = await read();

        expect(trigger.computerFrom).toBeGreaterThan(0);

        // Switched on again before the uninstall is over: it is kept, as it is no longer what the plugin made, and off.
        const { generation } = begun;

        await run(async (context) => await context.db.patch("triggers", triggerId, { enabled: true }));
        await finishAll(installId, generation);
        await expect(read()).resolves.toMatchObject({ enabled: false, pluginMarker: "" });

        const { computerFrom } = await read();

        expect(computerFrom).toBeGreaterThan(trigger.computerFrom);
    });

    it("keeps the links when the slot release fails after the last trigger, so the retry still deletes the trigger", async () => {
        const { installId, triggerIds } = await installed(1);
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        // The trigger and the links go in calls before the slot release, so the slot fails on the final call only.
        const first = await run(async (context) => await finishUninstallRows(context, installId, begun.generation, { pendingSkills: [] }));

        expect(first).toMatchObject({ hasMore: true, removed: 1 });

        slotFailure.fail = true;

        try {
            await expect(
                (async () => {
                    for (let call = 0; call < 5; call += 1) {
                        await run(async (context) => await finishUninstallRows(context, installId, begun.generation, { pendingSkills: [], settled: true }));
                    }
                })(),
            ).rejects.toThrow("slot release failed");
        } finally {
            slotFailure.fail = false;
        }

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).not.toBeNull();

        const result = await finishAll(installId, begun.generation);

        expect(result).toMatchObject({ kept: [] });
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerIds[0] } }))).toBeNull();
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toBeNull();
    });

    it("keeps the install when a link delete fails, so a retry finishes the clean-up", async () => {
        const { installId } = await installed(2);
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        // The triggers first, one a call.
        for (let call = 0; call < 2; call += 1) {
            await run(async (context) => await finishUninstallRows(context, installId, begun.generation, { pendingSkills: [], settled: call > 0 }));
        }

        const failing = async (context: any) => {
            const db = new Proxy(context.db, {
                get: (target, key, receiver) => {
                    if (key === "delete") {
                        return async (table: string, id: string) => {
                            if (table === "pluginItems") {
                                throw new Error("link delete failed");
                            }

                            return await target.delete(table, id);
                        };
                    }

                    return Reflect.get(target, key, receiver);
                },
            });

            return await finishUninstallRows({ ...context, db }, installId, begun.generation, { pendingSkills: [], settled: true });
        };

        await expect(run(failing)).rejects.toThrow("link delete failed");
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).not.toBeNull();

        // The install row is still there for a retry to find, and the retry finishes the clean-up.
        await finishAll(installId, begun.generation);

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toBeNull();

        const { page: links } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));

        expect(links).toHaveLength(0);
    });

    it("keeps an edited trigger, switched off and detached, and reports it by name", async () => {
        const { triggerIds } = await installed(2);
        const [edited, untouched] = triggerIds;

        await run(async (context) => await context.db.patch("triggers", edited, { description: "Changed by the owner." }));
        await addRuns(edited!, 2);

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        const result = await finishAll(begun.installId, begun.generation);

        expect(result).toMatchObject({ kept: ["Daily 0"], removed: 1 });
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: edited } }))).toMatchObject({
            enabled: false,
            pluginInstallId: "",
            pluginMarker: "",
        });
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: untouched } }))).toBeNull();

        const { page: runs } = await run(async (context) => await context.db.triggerExecutions.findMany({ where: { triggerId: edited } }));

        expect(runs).toHaveLength(2);
        expect(routeDeletes).toEqual([`trigger:${untouched}`]);
    });

    it("keeps a trigger whose only edit is a check-first setting", async () => {
        const { triggerIds } = await installed(1);
        const [edited] = triggerIds;

        await run(
            async (context) =>
                await context.db.patch("triggers", edited, { checksFirst: true, precheck: { sources: [{ kind: "page", url: "https://example.com" }] } }),
        );

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        const result = await finishAll(begun.installId, begun.generation);

        expect(result).toMatchObject({ kept: ["Daily 0"], removed: 0 });
    });

    it("deletes more triggers than one call handles over several calls, the install last", async () => {
        const count = TRIGGERS_PER_CALL * 2 + 1;
        const { triggerIds } = await installed(count);
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        const first = await run(async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: [] }));

        expect(first).toMatchObject({ hasMore: true, removed: TRIGGERS_PER_CALL });
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: begun.installId } }))).not.toBeNull();

        const rest = await finishAll(begun.installId, begun.generation);

        expect(rest.removed).toBe(count - TRIGGERS_PER_CALL);

        for (const triggerId of triggerIds) {
            expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }))).toBeNull();
        }

        expect(routeDeletes).toHaveLength(count);
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: begun.installId } }))).toBeNull();
    });

    it("reads the runs of one trigger per call", async () => {
        const { triggerIds } = await installed(2);

        for (const triggerId of triggerIds) {
            await addRuns(triggerId, 3);
        }

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        const first = await run(async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: [] }));

        expect(first).toMatchObject({ hasMore: true, removed: 1 });
        expect(routeDeletes).toHaveLength(1);
    });

    it("deletes a trigger with very many runs in one call and leaves the rest to a scheduled purge", async () => {
        const { triggerIds } = await installed(1);
        const [triggerId] = triggerIds;

        await addRuns(triggerId!, 1000);

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        const first = await run(async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: [] }));

        expect(first).toMatchObject({ removed: 1 });
        expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }))).toBeNull();

        const left = async () => {
            const { page } = await run(async (context) => await context.db.triggerExecutions.findMany({ where: { triggerId } }));

            return page.length;
        };

        expect(await left()).toBe(1000 - TRIGGER_RUN_BATCH);
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ triggerId });

        for (let call = 0; call < 60 && (await left()) > 0; call += 1) {
            await run(async (context) => await context.runMutation(purgeTriggerExecutions, { triggerId }));
        }

        expect(await left()).toBe(0);

        await finishAll(begun.installId, begun.generation);

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: begun.installId } }))).toBeNull();
    });
});
