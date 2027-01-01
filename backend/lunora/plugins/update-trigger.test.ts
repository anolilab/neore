import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { patchRow } from "../lib/patch";
import { createPluginTrigger, dropTriggerRoute, writeTriggerRoute } from "../triggers/functions";
import { triggerRowHash } from "./entry-hash";
import { createInstallRow, finishInstall, recordCreated, recordIntent } from "./install-steps";
import { markerFor } from "./logic";
import { beginUpdate, detachChild, dropChildLink, failUpdate, removeChild, updateTriggerChild } from "./update-apply";
import { signedIn } from "../../test/signed-in";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

// The route table is `.global()` (D1), which the harness cannot store; routing is not under test here.
const routes = vi.hoisted(() => {
    return { deleted: [] as string[], set: [] as string[] };
});

vi.mock("../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-routes")>()),
        deleteShardRoute: async (_context: unknown, _kind: string, id: string) => {
            routes.deleted.push(id);
        },
        setShardRoute: async (_context: unknown, _kind: string, id: string) => {
            routes.set.push(id);
        },
    };
});

// What the links held when the old trigger's rows were deleted: a type change must settle its link after that delete.
const deleteProbe = vi.hoisted(() => {
    return { fail: false, links: [] as { itemId?: string; pendingHash?: string }[] };
});

vi.mock("../triggers/functions", async (importOriginal) => {
    const original = await importOriginal<typeof import("../triggers/functions")>();

    return {
        ...original,
        deleteTriggerRows: async (context: any, ...rest: [unknown, unknown?]) => {
            const { page } = await context.db.pluginItems.findMany({ consistency: "primary", where: {} });

            if (deleteProbe.fail) {
                throw new Error("delete failed");
            }

            deleteProbe.links = page.map((row: { itemId?: string; pendingHash?: string }) => {
                return { itemId: row.itemId, pendingHash: row.pendingHash };
            });

            return await (original.deleteTriggerRows as (...args: unknown[]) => Promise<number>)(context, ...rest);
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
const INSTALL_KEY = "trigger:0";
const DAILY = { cronExpression: "0 9 * * *", model: "claude-haiku-5-5", name: "Daily summary", type: "schedule" as const };
const REVISED = { ...DAILY, cronExpression: "0 10 * * *", name: "Morning summary" };

describe("updating a trigger in place", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        routes.deleted.length = 0;
        routes.set.length = 0;
        deleteProbe.fail = false;
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> =>
        await signedIn(harness, OWNER).run(async (context: any) => await function_(context));

    /** An installed plugin with one schedule trigger, enabled by the person. */
    const installed = async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: await triggerRowHash(DAILY),
                    entryKey: INSTALL_KEY,
                    generation: first.generation,
                    installId,
                    kind: "trigger",
                    userId: OWNER,
                }),
        );
        const triggerId = await run(
            async (context) =>
                await context.runMutation(createPluginTrigger, {
                    ...DAILY,
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, INSTALL_KEY),
                    userId: OWNER,
                }),
        );

        await run(
            async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: triggerId.triggerId }),
        );
        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));
        await run(async (context) => await context.db.patch("triggers", triggerId.triggerId, { enabled: true }));

        return { installId, intentId, triggerId: triggerId.triggerId };
    };

    const update = (installId: string, generation: number, contentHash: string) =>
        run(
            async (context) =>
                await context.runMutation(updateTriggerChild, {
                    contentHash,
                    cronExpression: REVISED.cronExpression,
                    entryKey: INSTALL_KEY,
                    generation,
                    installId,
                    model: REVISED.model,
                    name: REVISED.name,
                    type: REVISED.type,
                    userId: OWNER,
                }),
        );

    it("rewrites an unedited trigger, switches it off, and records the new hash", async () => {
        const { installId, intentId, triggerId } = await installed();

        await update(installId, 1, await triggerRowHash(REVISED));

        const trigger = await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }));
        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));

        expect(trigger).toMatchObject({ cronExpression: "0 10 * * *", enabled: false, name: "Morning summary" });
        expect(link).toMatchObject({ contentHash: await triggerRowHash(REVISED), pendingHash: "" });
    });

    it("refuses to rewrite a trigger the person has edited, and leaves it as it is", async () => {
        const { installId, triggerId } = await installed();

        await run(async (context) => await context.db.patch("triggers", triggerId, { description: "Changed by the owner." }));

        await expect(update(installId, 1, await triggerRowHash(REVISED))).rejects.toThrow("was edited");

        const trigger = await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }));

        expect(trigger).toMatchObject({ cronExpression: "0 9 * * *", description: "Changed by the owner.", enabled: true });
    });

    it("drops the due time of the old schedule when the cron changes, so re-enabling cannot fire once on it", async () => {
        const { installId, triggerId } = await installed();

        await run(async (context) => await context.db.patch("triggers", triggerId, { nextTriggerAt: Date.now() + 3_600_000 }));
        await update(installId, 1, await triggerRowHash(REVISED));

        const trigger = await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }));

        expect(trigger?.nextTriggerAt).toBeUndefined();
    });

    it("keeps the due time when the update leaves the schedule as it was", async () => {
        const { installId, triggerId } = await installed();
        const due = Date.now() + 3_600_000;

        await run(async (context) => await context.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await run(
            async (context) =>
                await context.runMutation(updateTriggerChild, {
                    contentHash: await triggerRowHash({ ...DAILY, name: "Renamed" }),
                    cronExpression: DAILY.cronExpression,
                    entryKey: INSTALL_KEY,
                    generation: 1,
                    installId,
                    model: DAILY.model,
                    name: "Renamed",
                    type: DAILY.type,
                    userId: OWNER,
                }),
        );

        const kept = await run(async (context) => await context.db.triggers.findFirst({ where: { _id: triggerId } }));

        expect(kept?.nextTriggerAt).toBe(due);
    });
});

const HOOK = {
    filters: [{ op: "equals" as const, path: "action", value: "opened" }],
    model: "claude-haiku-5-5",
    name: "Hook",
    type: "webhook" as const,
    webhookSignatureScheme: "timestamped" as const,
};

describe("rewriting a trigger of any type", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        routes.deleted.length = 0;
        routes.set.length = 0;
        deleteProbe.fail = false;
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> =>
        await signedIn(harness, OWNER).run(async (context: any) => await function_(context));

    /** An installed plugin with one trigger of the given content, as install creates it. */
    const installedWith = async (content: Record<string, unknown>) => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: await triggerRowHash(content as never),
                    entryKey: INSTALL_KEY,
                    generation: first.generation,
                    installId,
                    kind: "trigger",
                    userId: OWNER,
                }),
        );
        const created = await run(
            async (context) =>
                await context.runMutation(createPluginTrigger, {
                    ...content,
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, INSTALL_KEY),
                    userId: OWNER,
                } as never),
        );

        await run(
            async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: created.triggerId }),
        );
        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));
        await run(async (context) => await context.db.patch("triggers", created.triggerId, { enabled: true }));

        return { installId, intentId, triggerId: created.triggerId as string };
    };

    const rewrite = (installId: string, content: Record<string, any>) =>
        run(
            async (context) =>
                await context.runMutation(updateTriggerChild, {
                    ...content,
                    contentHash: await triggerRowHash(content as never),
                    entryKey: INSTALL_KEY,
                    generation: 1,
                    installId,
                    userId: OWNER,
                } as never),
        );

    const triggers = async () => {
        const { page } = await run(async (context) => await context.db.triggers.findMany({ where: { userId: OWNER } }));

        return page as any[];
    };

    it("rewrites a webhook in place: same id, secret and route, filters stored as creation stores them", async () => {
        const { installId, triggerId } = await installedWith(HOOK);
        const [before] = await triggers();
        const revised = {
            ...HOOK,
            filters: [{ op: "exists" as const, path: "pull_request" }],
            inputTemplate: "Review {{payload}}",
            name: "Renamed hook",
        };

        const result = await rewrite(installId, revised);
        const after = await triggers();

        expect(result.webhookSecret).toBeUndefined();
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({
            _id: triggerId,
            enabled: false,
            filters: revised.filters,
            inputTemplate: "Review {{payload}}",
            name: "Renamed hook",
            webhookSignatureScheme: "timestamped",
        });
        expect(after[0].webhookSecret).toBe(before.webhookSecret);
        expect(routes.deleted).toStrictEqual([]);
        expect(await triggerRowHash(after[0])).toBe(await triggerRowHash(revised));
    });

    it("replaces a webhook whose signature scheme changes, with a new secret returned once, since the scheme is fixed with the secret", async () => {
        const { installId, triggerId } = await installedWith(HOOK);
        const [before] = await triggers();
        const revised = { ...HOOK, name: "Native hook", webhookSignatureScheme: "native" as const };

        const result = await rewrite(installId, revised);
        const after = await triggers();

        expect(typeof result.webhookSecret).toBe("string");
        expect(after).toHaveLength(1);
        expect(after[0]._id).not.toBe(triggerId);
        expect(after[0]).toMatchObject({ pluginMarker: markerFor(installId, INSTALL_KEY), webhookSignatureScheme: "native" });
        expect(after[0].webhookSecret).not.toBe(before.webhookSecret);
        expect(await triggerRowHash(after[0])).toBe(await triggerRowHash(revised));
    });

    it("drops the filters a new version leaves out of a webhook", async () => {
        const { installId } = await installedWith(HOOK);
        const revised = { ...HOOK, filters: undefined, name: "No filters" };

        await rewrite(installId, revised);

        const [after] = await triggers();

        expect(after.filters).toBeUndefined();
        expect(await triggerRowHash(after)).toBe(await triggerRowHash(revised));
    });

    it("refuses a webhook template that could render past the prompt limit, as creation does", async () => {
        const { installId, triggerId } = await installedWith(HOOK);

        await expect(rewrite(installId, { ...HOOK, inputTemplate: `{{payload}} ${"{{payload}} ".repeat(400)}` })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringContaining("This Input Template can render to"),
        });

        const [after] = await triggers();

        expect(after).toMatchObject({ _id: triggerId, enabled: true });
    });

    it("keeps an edited webhook as it is", async () => {
        const { installId, triggerId } = await installedWith(HOOK);

        await run(async (context) => await context.db.patch("triggers", triggerId, { description: "Changed by the owner." }));
        await expect(rewrite(installId, { ...HOOK, name: "Renamed hook" })).rejects.toThrow("was edited");

        const [after] = await triggers();

        expect(after).toMatchObject({ description: "Changed by the owner.", enabled: true, name: "Hook" });
    });

    it("turns a schedule into a webhook in one step: old row gone, new row marked and routed, secret returned once", async () => {
        const { installId, intentId, triggerId } = await installedWith(DAILY);

        await run(
            async (context) => await context.db.insert("triggerExecutions", { startedAt: Date.now(), status: "running", triggerId, userId: OWNER } as never),
        );

        const result = await rewrite(installId, HOOK);
        const after = await triggers();
        const executions = await run(async (context) => await context.db.triggerExecutions.findMany({ where: { triggerId } }));
        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: intentId } }));

        expect(typeof result.webhookSecret).toBe("string");
        expect(after).toHaveLength(1);
        expect(after[0]._id).not.toBe(triggerId);
        expect(after[0]).toMatchObject({ enabled: false, pluginInstallId: installId, pluginMarker: markerFor(installId, INSTALL_KEY), type: "webhook" });
        expect(after[0].cronExpression).toBeUndefined();
        expect(executions.page).toHaveLength(0);
        // The old route is a global write: it goes in a job that runs once the shard commits, not inside the mutation.
        expect(routes.deleted).not.toContain(triggerId);
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ triggerId });

        await run(async (context) => await context.runMutation(dropTriggerRoute, { triggerId }));

        expect(routes.deleted).toContain(triggerId);
        expect(routes.set).not.toContain(after[0]._id);

        await run(async (context) => await context.runMutation(writeTriggerRoute, { triggerId: after[0]._id }));

        expect(routes.set).toContain(after[0]._id);
        expect(link).toMatchObject({ contentHash: await triggerRowHash(HOOK), itemId: after[0]._id, pendingHash: "" });
        expect(await triggerRowHash(after[0])).toBe(await triggerRowHash(HOOK));
    });

    it("turns a webhook into a schedule, and leaves an edited webhook alone when the type changes", async () => {
        const { installId, triggerId } = await installedWith(HOOK);

        await run(async (context) => await context.db.patch("triggers", triggerId, { description: "Changed by the owner." }));
        await expect(rewrite(installId, DAILY)).rejects.toThrow("was edited");
        const [unchanged] = await triggers();

        expect(unchanged._id).toBe(triggerId);

        // Back to the installed content: the description the owner added is removed again.
        await run(async (context) => await patchRow(context.db, "triggers", unchanged, { description: undefined }));

        const result = await rewrite(installId, DAILY);
        const [after] = await triggers();

        expect(result.webhookSecret).toBeUndefined();
        expect(after).toMatchObject({ cronExpression: DAILY.cronExpression, type: "schedule" });
        expect(after.webhookSecret).toBeUndefined();
        expect(routes.deleted).not.toContain(triggerId);
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ triggerId });
    });

    it("settles the link only after the old trigger's rows are deleted, so the link is the mutation's last global write", async () => {
        const { installId, triggerId } = await installedWith(DAILY);

        deleteProbe.links = [];
        await rewrite(installId, HOOK);

        // At the delete the link still names the old trigger and is pending; afterwards it names the new one.
        expect(deleteProbe.links).toHaveLength(1);
        expect(deleteProbe.links[0]?.pendingHash).not.toBe("");
        expect(deleteProbe.links[0]?.itemId).toBe(triggerId);
    });

    it("removes a dropped webhook's route from a job, so a throw after the delete leaves the route in place", async () => {
        const { installId, triggerId } = await installedWith(HOOK);
        const remove = async () =>
            await run(async (context) => await context.runMutation(removeChild, { entryKey: INSTALL_KEY, generation: 1, installId, userId: OWNER }));

        routes.deleted.length = 0;
        await expect(
            run(async (context) => {
                await context.runMutation(removeChild, { entryKey: INSTALL_KEY, generation: 1, installId, userId: OWNER });

                throw new Error("later write failed");
            }),
        ).rejects.toThrow("later write failed");
        expect(routes.deleted).toStrictEqual([]);

        await remove();

        expect(routes.deleted).not.toContain(triggerId);
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ triggerId });

        await run(async (context) => await context.runMutation(dropTriggerRoute, { triggerId }));

        expect(routes.deleted).toContain(triggerId);
    });

    it.each([
        ["removed", removeChild],
        ["detached", detachChild],
    ])("keeps the link of a %s trigger until that write has committed", async (_case, step) => {
        const { installId } = await installedWith(HOOK);
        const ids = { entryKey: INSTALL_KEY, generation: 1, installId };
        const link = async () => await run(async (context) => await context.db.pluginItems.findFirst({ where: { entryKey: INSTALL_KEY, installId } }));
        const drop = async () => await run(async (context) => await context.runMutation(dropChildLink, ids));

        await expect(
            run(async (context) => {
                await context.runMutation(step, { ...ids, userId: OWNER });

                throw new Error("later write failed");
            }),
        ).rejects.toThrow("later write failed");

        // The trigger is the plugin's again, so its link must be there for a retry to find, and dropping it now does nothing.
        await drop();
        expect(await link()).not.toBeNull();

        await run(async (context) => await context.runMutation(step, { ...ids, userId: OWNER }));
        await drop();
        expect(await link()).toBeNull();
    });

    it("ends what a detached trigger with an agent on the person's computer has not begun there", async () => {
        const { installId } = await installedWith(HOOK);
        const read = async () => await run(async (context) => await context.db.triggers.findFirst({ where: { pluginInstallId: installId } }));
        const { _id: triggerId } = await read();

        await run(async (context) => {
            const deviceId = await context.db.insert("devices", { createdAt: 1, name: "Laptop", userId: OWNER });
            const computerAgent = { agentKey: "claude", agentLabel: "Claude Code", deviceId, deviceName: "Laptop", folderId: "f1", folderLabel: "neore" };

            await context.db.patch("triggers", triggerId, { computerAgent, enabled: true });
        });
        await run(async (context) => await context.runMutation(detachChild, { entryKey: INSTALL_KEY, generation: 1, installId, userId: OWNER }));

        const detached = await run(async (context) => await context.db.get("triggers", triggerId));

        expect(detached).toMatchObject({ enabled: false, pluginMarker: "" });
        expect(detached.computerFrom).toBeGreaterThan(0);
    });

    it("drops the link of a removed trigger when the update fails before the link's own step, and keeps a remaining trigger's", async () => {
        const link = async (installId: string) =>
            await run(async (context) => await context.db.pluginItems.findFirst({ where: { entryKey: INSTALL_KEY, installId } }));
        const { installId } = await installedWith(HOOK);
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const fail = async (heldGeneration: number) =>
            await run(
                async (context) =>
                    await context.runMutation(failUpdate, {
                        contentHash: HASH,
                        createKeys: [],
                        generation: heldGeneration,
                        installId,
                        keepForRepair: false,
                        partial: true,
                        removeKeys: [INSTALL_KEY],
                    }),
            );

        // Failed before the removal: the trigger is still the plugin's.
        await fail(generation);
        expect(await link(installId)).not.toBeNull();

        const again = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: generation, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(async (context) => await context.runMutation(removeChild, { entryKey: INSTALL_KEY, generation: again, installId, userId: OWNER }));
        await fail(again);

        // No link is left to read as the owner's removal, so a version that brings the key back creates the trigger.
        expect(await link(installId)).toBeNull();
    });

    it("keeps the route of a trigger that still exists when the route job runs", async () => {
        const { triggerId } = await installedWith(HOOK);

        await run(async (context) => await context.runMutation(dropTriggerRoute, { triggerId }));

        expect(routes.deleted).not.toContain(triggerId);
    });

    it("keeps the old webhook and its route when the replacement cannot be made", async () => {
        const { installId, triggerId } = await installedWith(HOOK);

        await expect(rewrite(installId, { ...DAILY, cronExpression: "not a schedule" })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringContaining("Schedule must be a 5-field cron expression"),
        });

        const [after] = await triggers();

        expect(after).toMatchObject({ _id: triggerId, type: "webhook" });
        expect(routes.deleted).not.toContain(triggerId);
    });

    it("returns the new trigger's id with the secret when a rewrite replaces the webhook", async () => {
        const { installId } = await installedWith(DAILY);

        const result = await rewrite(installId, HOOK);
        const [after] = await triggers();

        expect(result.triggerId).toBe(after._id);
        expect(typeof result.webhookSecret).toBe("string");
    });

    it("writes the replacement's route from a job, so a failed swap leaves no route", async () => {
        const { installId, triggerId } = await installedWith(DAILY);

        routes.set.length = 0;
        deleteProbe.fail = true;
        await expect(rewrite(installId, HOOK)).rejects.toThrow("delete failed");
        expect(routes.set).toStrictEqual([]);

        deleteProbe.fail = false;

        const result = await rewrite(installId, HOOK);

        expect(routes.set).toStrictEqual([]);

        await run(async (context) => await context.runMutation(writeTriggerRoute, { triggerId: result.triggerId }));
        await run(async (context) => await context.runMutation(writeTriggerRoute, { triggerId: result.triggerId }));

        expect(routes.set).not.toContain(triggerId);
        expect(routes.set.filter((id) => id === result.triggerId).length).toBeGreaterThan(0);
    });

    it("leaves the link naming the old trigger and its hash when the old trigger's delete throws", async () => {
        const { installId, triggerId } = await installedWith(DAILY);
        const [before] = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ consistency: "primary", where: { installId } });

            return page;
        });

        deleteProbe.fail = true;
        await expect(rewrite(installId, HOOK)).rejects.toThrow("delete failed");
        deleteProbe.fail = false;

        const [link] = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ consistency: "primary", where: { installId } });

            return page;
        });

        expect(link).toMatchObject({ contentHash: before.contentHash, itemId: triggerId });
    });

    it("writes no route for a trigger that is gone when the job runs", async () => {
        await run(async (context) => await context.runMutation(writeTriggerRoute, { triggerId: "missing" }));

        expect(routes.set).toStrictEqual([]);
    });

    it("rewrites nothing while the account is being deleted", async () => {
        const { installId } = await installedWith(DAILY);

        await run(async (context) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));
        await expect(rewrite(installId, HOOK)).rejects.toThrow("being deleted");
    });
});
