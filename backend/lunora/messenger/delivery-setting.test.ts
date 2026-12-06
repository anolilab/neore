/**
 * The setting that names where a finished run is announced, and what the send trusts about it: only the owner's own
 * deliverable connection can be named, a pairing in a group never becomes deliverable, unpairing or deleting a
 * connection clears every setting naming it, and one run queued twice schedules one send (a real claim, not a fake).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { queueMessengerDelivery, readDeliveryTarget } from "../notifications/messenger-delivery";
import schema from "../schema";
import { CLEAR_BATCH as TASK_CLEAR_BATCH, setTaskDelivery } from "../tasks/delivery";
import { CLEAR_BATCH, setTriggerDelivery } from "../triggers/delivery";
import { deleteConnection, pairConnection, regeneratePairingCode, touchConnection } from "./functions";
import { hashPairingCode } from "./lib/pairing";

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), SITE_URL: "https://app.example" };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        checkRateLimit: async () => {
            return { ok: true };
        },
        rateLimitGuard: async () => undefined,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const session = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, email: "", id: context.auth.userId, isAdmin: false, name: "", userId: context.auth.userId } : null;

    return { ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()), getSessionUser: session, getSessionUserForQuery: session };
});

const OWNER = "user-owner";

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const paired = { direct: true, platformChatId: "chat-1", platformUserId: "contact-1" };

const connection = async (fields: Record<string, unknown> = {}, userId = OWNER): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("messengerConnections", { connectedAt: 1, platform: "telegram", status: "active", userId, ...paired, ...fields }),
    );

const trigger = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                enabled: true,
                model: "m",
                name: "Daily",
                triggerCount: 0,
                type: "schedule",
                updatedAt: 1,
                userId: OWNER,
                ...fields,
            }),
    );

const task = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("tasks", {
                attemptCount: 0,
                createdAt: 1,
                dependsOn: [],
                instructions: "Summarise",
                maxRepairRounds: 1,
                recurring: true,
                status: "todo",
                title: "Report",
                updatedAt: 1,
                userId: OWNER,
                ...fields,
            }),
    );

const row = async (table: "messengerConnections" | "tasks" | "triggers", id: string): Promise<Record<string, unknown>> =>
    await harness.run(async (ctx: any) => await ctx.db.get(table, id));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("setTriggerDelivery and setTaskDelivery", () => {
    it("name the owner's own deliverable connection, and clear it with null", async () => {
        const connectionId = await connection();
        const triggerId = await trigger();
        const taskId = await task();

        await as(OWNER).mutation(setTriggerDelivery as never, { connectionId, triggerId } as never);
        await as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId } as never);
        expect(await row("triggers", triggerId)).toMatchObject({ deliverTo: connectionId });
        expect(await row("tasks", taskId)).toMatchObject({ deliverTo: connectionId });

        await as(OWNER).mutation(setTriggerDelivery as never, { connectionId: null, triggerId } as never);
        await as(OWNER).mutation(setTaskDelivery as never, { connectionId: null, taskId } as never);
        expect(await row("triggers", triggerId)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", taskId)).not.toHaveProperty("deliverTo");
    });

    it.each([
        ["another user's connection", { userId: "user-other" }, "NOT_FOUND"],
        ["a group chat", { direct: undefined }, "BAD_REQUEST"],
        ["a paused connection", { status: "paused" }, "BAD_REQUEST"],
        ["a platform with no rule for it", { platform: "discord" }, "BAD_REQUEST"],
        ["an unpaired connection", { platformChatId: undefined, platformUserId: undefined }, "BAD_REQUEST"],
    ])("refuse %s with %s, and change nothing", async (_name, fields, code) => {
        const connectionId = await connection(fields);
        const triggerId = await trigger();
        const taskId = await task();

        await expect(as(OWNER).mutation(setTriggerDelivery as never, { connectionId, triggerId } as never)).rejects.toMatchObject({ code });
        await expect(as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId } as never)).rejects.toMatchObject({ code });
        expect(await row("triggers", triggerId)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", taskId)).not.toHaveProperty("deliverTo");
    });

    it("refuse a connection that is gone with NOT_FOUND", async () => {
        const connectionId = await connection();

        await harness.run(async (ctx: any) => await ctx.db.delete("messengerConnections", connectionId));

        await expect(as(OWNER).mutation(setTriggerDelivery as never, { connectionId, triggerId: await trigger() } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        await expect(as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId: await task() } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
    });

    it("refuse a routine or task of someone else with NOT_FOUND", async () => {
        const connectionId = await connection();

        await expect(as("user-other").mutation(setTriggerDelivery as never, { connectionId, triggerId: await trigger() } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        await expect(as("user-other").mutation(setTaskDelivery as never, { connectionId, taskId: await task() } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
    });

    it("refuse a task that is not recurring or is worked by a coding agent, but let its setting be cleared", async () => {
        const connectionId = await connection();
        const oneOff = await task({ recurring: false });
        const worked = await task({ codingAgent: { agent: "codex", repoUrl: "anolilab/neore" } });

        await expect(as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId: oneOff } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId: worked } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", oneOff, { deliverTo: connectionId }));
        await as(OWNER).mutation(setTaskDelivery as never, { connectionId: null, taskId: oneOff } as never);
        expect(await row("tasks", oneOff)).not.toHaveProperty("deliverTo");
    });
});

describe("what makes a connection deliverable", () => {
    const pair = async (id: string, direct?: boolean) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(pairConnection, {
                    codeHash: await hashPairingCode("AAAA-BBBB"),
                    connectionId: id,
                    ...(direct !== undefined && { direct }),
                    platformChatId: "chat-1",
                    platformUserId: "contact-1",
                }),
        );

    const unpaired = async () =>
        await connection({
            direct: undefined,
            pairingCodeExpiresAt: Date.now() + 60_000,
            pairingCodeHash: await hashPairingCode("AAAA-BBBB"),
            platformChatId: undefined,
            platformUserId: undefined,
        });

    it("is set when the pairing message came from a one-to-one chat, and not from a group", async () => {
        const group = await unpaired();
        const direct = await unpaired();

        await expect(pair(group)).resolves.toBe(true);
        await expect(pair(direct, true)).resolves.toBe(true);

        expect(await row("messengerConnections", group)).not.toHaveProperty("direct");
        expect(await row("messengerConnections", direct)).toMatchObject({ direct: true });
    });

    it("is learned from a later one-to-one message in the paired chat only", async () => {
        const id = await connection({ direct: undefined });
        const touch = async (directChatId: string) =>
            await harness.run(async (ctx: any) => await ctx.runMutation(touchConnection, { connectionId: id, directChatId }));

        await touch("another-chat");
        expect(await row("messengerConnections", id)).not.toHaveProperty("direct");

        await touch("chat-1");
        expect(await row("messengerConnections", id)).toMatchObject({ direct: true });
    });
});

describe("a connection that goes away", () => {
    /** More routines and tasks naming one connection than a single read returns, so a bounded clear would leave some behind. */
    const manyNaming = async (connectionId: string) => {
        const triggers: string[] = [];
        const tasks: string[] = [];

        for (let index = 0; index < Math.max(CLEAR_BATCH, TASK_CLEAR_BATCH) + 3; index += 1) {
            triggers.push(await trigger({ deliverTo: connectionId }));
            tasks.push(await task({ deliverTo: connectionId }));
        }

        return { tasks, triggers };
    };

    const stillNaming = async (ids: { tasks: string[]; triggers: string[] }) => {
        const rows = [
            ...(await Promise.all(ids.triggers.map(async (id) => await row("triggers", id)))),
            ...(await Promise.all(ids.tasks.map(async (id) => await row("tasks", id)))),
        ];

        return rows.filter((entry) => entry.deliverTo !== undefined).length;
    };

    it("clears the setting of every routine and task naming it when the contact is unpaired, and the direct flag", async () => {
        const connectionId = await connection();
        const other = await connection({ platform: "slack" });
        const named = await trigger({ deliverTo: connectionId });
        const elsewhere = await task({ deliverTo: other });
        const namedTask = await task({ deliverTo: connectionId });

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        expect(await row("triggers", named)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", namedTask)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", elsewhere)).toMatchObject({ deliverTo: other });
        expect(await row("messengerConnections", connectionId)).not.toHaveProperty("direct");
    });

    it("clears them when the connection is deleted", async () => {
        const connectionId = await connection();
        const named = await trigger({ deliverTo: connectionId });
        const namedTask = await task({ deliverTo: connectionId });

        await as(OWNER).mutation(deleteConnection as never, { connectionId } as never);

        expect(await row("triggers", named)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", namedTask)).not.toHaveProperty("deliverTo");
    });

    it("clears every one when more than a page of them name it, on unpairing and on deletion", async () => {
        const unpaired = await connection();
        const deleted = await connection({ platform: "slack" });
        const keptTrigger = await trigger({ deliverTo: await connection({ platform: "slack" }) });
        const first = await manyNaming(unpaired);
        const second = await manyNaming(deleted);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId: unpaired } as never);
        await as(OWNER).mutation(deleteConnection as never, { connectionId: deleted } as never);

        expect(await stillNaming(first)).toBe(0);
        expect(await stillNaming(second)).toBe(0);
        expect(await row("triggers", keptTrigger)).toHaveProperty("deliverTo");
    });
});

describe("readDeliveryTarget", () => {
    const read = async (kind: "task" | "trigger", sourceId: string, userId = OWNER) =>
        await harness.run(async (ctx: any) => await ctx.runQuery(readDeliveryTarget, { kind, sourceId, userId }));

    it("answers what the routine or task names now, and nothing for another owner's", async () => {
        const connectionId = await connection();
        const triggerId = await trigger({ deliverTo: connectionId });
        const taskId = await task();

        expect(await read("trigger", triggerId)).toEqual({ connectionId, deleting: false });
        expect(await read("task", taskId)).toEqual({ connectionId: null, deleting: false });
        expect(await read("trigger", triggerId, "user-other")).toEqual({ connectionId: null, deleting: false });
    });

    it("reports an owner whose erasure has begun", async () => {
        await harness.run(
            async (ctx: any) => await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "processing", userId: OWNER }),
        );

        expect(await read("trigger", await trigger())).toMatchObject({ deleting: true });
    });
});

describe("queueMessengerDelivery with a real claim", () => {
    const run = (connectionId: string, runKey = "exec-1") => {
        return { connectionId, kind: "trigger" as const, name: "Daily", runKey, sourceId: "trigger-1", threadId: "thread-1", userId: OWNER };
    };

    const recording = (db: unknown, scheduled: unknown[], fail = false) =>
        ({
            db,
            scheduler: {
                runAfter: async (_delay: number, _ref: unknown, args: unknown) => {
                    if (fail) {
                        throw new Error("queue down");
                    }

                    scheduled.push(args);
                },
            },
        }) as never;

    it("schedules one send when the same run is queued twice", async () => {
        const connectionId = await connection();
        const scheduled: unknown[] = [];

        await harness.run(async (ctx: any) => {
            await queueMessengerDelivery(recording(ctx.db, scheduled), run(connectionId) as never);
            await queueMessengerDelivery(recording(ctx.db, scheduled), run(connectionId) as never);
        });

        expect(scheduled).toHaveLength(1);
    });

    it("leaves no claim behind when the schedule throws, so a redelivered settlement queues the run once", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});

        const connectionId = await connection();
        const scheduled: unknown[] = [];
        const outcomes: string[] = [];

        await harness.run(async (ctx: any) => {
            outcomes.push(
                await queueMessengerDelivery(recording(ctx.db, scheduled, true), run(connectionId) as never),
                await queueMessengerDelivery(recording(ctx.db, scheduled), run(connectionId) as never),
                await queueMessengerDelivery(recording(ctx.db, scheduled), run(connectionId) as never),
            );
        });

        expect(outcomes).toEqual(["failed", "queued", "skipped"]);
        expect(scheduled).toHaveLength(1);
    });
});
