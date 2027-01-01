/**
 * The setting that names where a finished run is announced, and what the send trusts about it: only the owner's own
 * deliverable connection can be named, a pairing in a group never becomes deliverable, unpairing or deleting a
 * connection clears every setting naming it, and one run queued twice schedules one send (a real claim, not a fake).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { queueMessengerDelivery, readDeliveryTarget } from "../notifications/messenger-delivery";
import schema from "../schema";
import { setTaskDelivery } from "../tasks/delivery";
import { setTriggerDelivery } from "../triggers/delivery";
import { clearConnectionDelivery, clearDeliveryBatch, CLEARING_RETRY, resumeDeliveryClearing } from "./delivery-clearing";
import { releaseClaim } from "../lib/claim-once";
import { CLEAR_BUDGET, CLEAR_MAX_BYTES, CLEAR_MAX_ROWS, clearWithinBudget } from "./delivery-target";
import { deleteConnection, markConnectionDirect, pairConnection, regeneratePairingCode } from "./functions";
import { hashPairingCode } from "./lib/pairing";
import { signedIn } from "../../test/signed-in";

const state = vi.hoisted(() => {
    return { failTaskClearing: false, followUps: [] as { args: Record<string, unknown>; delayMs: number; retry: unknown; shardKey: string }[] };
});

// The harness is one database for every shard and has no scheduler: what the clearing asks to run later is recorded here, and
// every other job goes to the scheduler the test hands in.
vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/shard-scheduler")>();

    return {
        ...actual,
        runAfterOnShard: async (
            scheduler: import("../lib/shard-scheduler").RunAfter,
            delayMs: number,
            target: { __lunoraRef: string },
            args: Record<string, unknown>,
            shardKey: string,
            retry?: import("../lib/shard-scheduler").RetryPolicy,
        ) => {
            if (!target.__lunoraRef.endsWith(":clearConnectionDelivery")) {
                return await actual.runAfterOnShard(scheduler, delayMs, target, args, shardKey, retry);
            }

            state.followUps.push({ args, delayMs, retry, shardKey });

            return "job";
        },
    };
});

// One failing batch: its writes roll back, and the scheduler's retry runs it again.
vi.mock("../tasks/delivery", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../tasks/delivery")>();

    return {
        ...actual,
        clearTaskDelivery: async (ctx: Parameters<typeof actual.clearTaskDelivery>[0], connectionId: Parameters<typeof actual.clearTaskDelivery>[1]) => {
            if (state.failTaskClearing) {
                state.failTaskClearing = false;

                throw new Error("the batch failed");
            }

            return await actual.clearTaskDelivery(ctx, connectionId);
        },
    };
});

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

const as = (userId: string) => signedIn(harness, userId);

const paired = { direct: true, platformChatId: "chat-1", platformUserId: "contact-1" };

const connection = async (fields: Record<string, unknown> = {}, userId = OWNER): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("messengerConnections", { connectedAt: 1, platform: "telegram", status: "active", userId, ...paired, ...fields }),
    );

const TRIGGER = { createdAt: 1, enabled: true, model: "m", name: "Daily", triggerCount: 0, type: "schedule", updatedAt: 1, userId: OWNER };

const trigger = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("triggers", { ...TRIGGER, ...fields }));

const TASK = {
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
};

const task = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("tasks", { ...TASK, ...fields }));

const byText = (one: string, other: string): number => one.localeCompare(other);

const row = async (table: "messengerConnections" | "tasks" | "triggers", id: string): Promise<Record<string, unknown>> =>
    await harness.run(async (ctx: any) => await ctx.db.get(table, id));

beforeEach(() => {
    harness = lunoraTest(schema as never);
    state.followUps.length = 0;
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
        ["a connection still stopping its announcements", { deliveryClearing: true }, "BAD_REQUEST"],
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
        const mark = async (chatId: string) => await harness.run(async (ctx: any) => await ctx.runMutation(markConnectionDirect, { chatId, connectionId: id }));

        await mark("another-chat");
        expect(await row("messengerConnections", id)).not.toHaveProperty("direct");

        await mark("chat-1");
        expect(await row("messengerConnections", id)).toMatchObject({ direct: true });
    });
});

describe("a connection that goes away", () => {
    /** Routines and tasks naming one connection, with the rows' ids so what is left can be counted. */
    const naming = async (connectionId: string, count: number, fields: Record<string, unknown> = {}) =>
        await harness.run(async (ctx: any) => {
            const many = Array.from({ length: count });
            const triggers: string[] = await ctx.db.triggers.insertMany(
                many.map(() => {
                    return { ...TRIGGER, deliverTo: connectionId, ...fields };
                }),
                { limit: count },
            );
            const tasks: string[] = await ctx.db.tasks.insertMany(
                many.map(() => {
                    return { ...TASK, deliverTo: connectionId };
                }),
                { limit: count },
            );

            return { tasks, triggers };
        });

    /** How many routines and tasks of `ids` still name a connection. */
    const left = async (ids: { tasks: string[]; triggers: string[] }) => {
        const named = async (table: "tasks" | "triggers", rows: string[]) => {
            const stored = await Promise.all(rows.map(async (id) => await row(table, id)));

            return stored.filter((entry) => entry.deliverTo !== undefined).length;
        };

        return { tasks: await named("tasks", ids.tasks), triggers: await named("triggers", ids.triggers) };
    };

    /** When the connection's current unpairing began (its clearing episode), if one is under way. */
    const episodeOf = async (connectionId: string): Promise<number | undefined> => {
        const stored = await row("messengerConnections", connectionId);

        const episode = stored?.deliveryClearingEpisode;

        return typeof episode === "number" ? episode : undefined;
    };

    const isMarked = async (connectionId: string): Promise<boolean> => {
        const stored = await row("messengerConnections", connectionId);

        return stored?.deliveryClearing === true;
    };

    /** One scheduled continuation, run the way the scheduler would. */
    const runNext = async (): Promise<void> => {
        const next = state.followUps.shift();

        if (next === undefined) {
            throw new Error("no continuation is scheduled");
        }

        await harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, next.args));
    };

    /** The scheduled continuations, run until none asks for another; what each left behind, in order. */
    const finishInBackground = async (ids: { tasks: string[]; triggers: string[] }) => {
        const steps: { left: { tasks: number; triggers: number } }[] = [];

        while (state.followUps.length > 0) {
            await runNext();
            steps.push({ left: await left(ids) });
        }

        return steps;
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
        expect(await isMarked(connectionId)).toBe(false);
        expect(state.followUps).toEqual([]);
    });

    it("clears them when the connection is deleted", async () => {
        const connectionId = await connection();
        const named = await trigger({ deliverTo: connectionId });
        const namedTask = await task({ deliverTo: connectionId });

        await as(OWNER).mutation(deleteConnection as never, { connectionId } as never);

        expect(await row("triggers", named)).not.toHaveProperty("deliverTo");
        expect(await row("tasks", namedTask)).not.toHaveProperty("deliverTo");
    });

    // CLEAR_MAX_ROWS routines and tasks plus three: the routines go first (the unpair's batch stops at the row cap before it
    // reaches the tasks), then the rest of the routines with the first CLEAR_MAX_ROWS tasks, then the last three tasks.
    const EXTRA = 3;
    const COUNT = CLEAR_MAX_ROWS + EXTRA;

    it("clears more than a batch of them across scheduled batches on the owner's shard, on unpairing, exactly", async () => {
        const connectionId = await connection();
        const keptTrigger = await trigger({ deliverTo: await connection({ platform: "slack" }) });
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        // The unpair's own batch cleared the first CLEAR_MAX_ROWS routines and asked for the rest on the owner's shard.
        expect(await left(ids)).toEqual({ tasks: COUNT, triggers: EXTRA });
        // The job names the episode: when this unpairing began, which is also what the connection's marker holds.
        const episode = await episodeOf(connectionId);

        expect(episode).toEqual(expect.any(Number));
        expect(state.followUps).toEqual([{ args: { connectionId, episode, userId: OWNER }, delayMs: 0, retry: CLEARING_RETRY, shardKey: OWNER }]);
        expect(await isMarked(connectionId)).toBe(true);

        const steps = await finishInBackground(ids);

        expect(steps).toEqual([{ left: { tasks: EXTRA, triggers: 0 } }, { left: { tasks: 0, triggers: 0 } }]);
        expect(await isMarked(connectionId)).toBe(false);
        expect(await row("triggers", keptTrigger)).toHaveProperty("deliverTo");
    });

    it("clears more than a batch of them across scheduled batches, on deletion, exactly", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(deleteConnection as never, { connectionId } as never);

        expect(await left(ids)).toEqual({ tasks: COUNT, triggers: EXTRA });
        expect(state.followUps).toHaveLength(1);
        expect(await finishInBackground(ids)).toEqual([{ left: { tasks: EXTRA, triggers: 0 } }, { left: { tasks: 0, triggers: 0 } }]);
    });

    /** What a budget of `maxBytes` makes of `total` routines of one size, a batch at a time: whether it ended the job, and what is left. */
    const expectedBatches = (total: number, perBatch: number): { done: boolean; left: number }[] => {
        const batches: { done: boolean; left: number }[] = [];

        for (let done = false, remaining = total; !done;) {
            const cleared = Math.min(perBatch, remaining);

            remaining -= cleared;
            // A batch that stopped on its budget cannot know nothing is left; one that ran out of rows can.
            done = cleared < perBatch;
            batches.push({ done, left: remaining });
        }

        return batches;
    };

    it("stops each batch on its byte budget, however few routines that is, and finishes across batches: exactly", async () => {
        const connectionId = await connection();
        const TOTAL = 10;
        const ids = await naming(connectionId, TOTAL, { systemPrompt: "x".repeat(1000) });
        const rowBytes = new TextEncoder().encode(JSON.stringify(await row("triggers", ids.triggers[0]!))).byteLength;
        // A budget of three and a half rows read and written: a batch stops after the fourth.
        const budget = { maxBytes: Math.round(3.5 * 2 * rowBytes), maxRows: CLEAR_MAX_ROWS };
        const perBatch = Math.ceil(budget.maxBytes / (2 * rowBytes));
        const batches: { done: boolean; left: number }[] = [];

        for (let done = false; !done;) {
            done = await harness.run(async (ctx: any) => await clearDeliveryBatch(ctx, connectionId as never, budget));
            const afterBatch = await left(ids);

            batches.push({ done, left: afterBatch.triggers });
        }

        expect(perBatch).toBe(4);
        expect(batches).toEqual(expectedBatches(TOTAL, perBatch));
        expect(batches).toEqual([
            { done: false, left: 6 },
            { done: false, left: 2 },
            { done: true, left: 0 },
        ]);
        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
    });

    it("stops a batch that has used its rows as well as one that has used its bytes", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, 7);

        await harness.run(async (ctx: any) => await clearDeliveryBatch(ctx, connectionId as never, { maxBytes: CLEAR_MAX_BYTES, maxRows: 3 }));

        expect(await left(ids)).toEqual({ tasks: 7, triggers: 4 });
    });

    it("keeps the real budget as the default, and a few big routines take it down: five of 900,000 characters, then the sixth", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, 6, { systemPrompt: "x".repeat(900_000) });
        const rowBytes = new TextEncoder().encode(JSON.stringify(await row("triggers", ids.triggers[0]!))).byteLength;

        expect(CLEAR_BUDGET).toEqual({ maxBytes: CLEAR_MAX_BYTES, maxRows: CLEAR_MAX_ROWS });
        // The real budget allows this many rows of this size a batch.
        expect(Math.ceil(CLEAR_MAX_BYTES / (2 * rowBytes))).toBe(5);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);
        // The routines' batch stopped on its byte budget before it reached the tasks, which still all name the connection.
        expect(await left(ids)).toEqual({ tasks: 6, triggers: 1 });

        expect(await finishInBackground(ids)).toEqual([{ left: { tasks: 0, triggers: 0 } }]);
    });

    it("is neither deliverable nor pairable while a batch is pending, so no new contact inherits a setting", async () => {
        const connectionId = await connection();

        await naming(connectionId, COUNT);
        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        // A pairing code is out, but a contact redeeming it now is refused, and a second unpairing waits.
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("messengerConnections", connectionId, {
                pairingCodeExpiresAt: Date.now() + 60_000,
                pairingCodeHash: await hashPairingCode("AAAA-BBBB"),
            });
        });

        const redeem = async () =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(pairConnection, {
                        codeHash: await hashPairingCode("AAAA-BBBB"),
                        connectionId,
                        direct: true,
                        platformChatId: "new-chat",
                        platformUserId: "new-contact",
                    }),
            );

        await expect(redeem()).resolves.toBe(false);
        expect(await row("messengerConnections", connectionId)).not.toHaveProperty("platformUserId");
        await expect(as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never)).rejects.toMatchObject({ code: "CONFLICT" });

        await finishInBackground({ tasks: [], triggers: [] });

        await expect(redeem()).resolves.toBe(true);
    });

    it("keeps the marker and the remaining settings when a batch fails, and a retry finishes the job", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        const next = state.followUps.shift()!;

        state.failTaskClearing = true;
        await expect(harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, next.args))).rejects.toThrow("the batch failed");
        expect(await isMarked(connectionId)).toBe(true);

        // The scheduler runs the same job again, as its retry policy says.
        state.followUps.push(next);
        await finishInBackground(ids);

        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
        expect(await isMarked(connectionId)).toBe(false);
    });

    /** The shard's housekeeping, run until it and the batches it asks for have nothing more to do. */
    /** The chain of jobs the unpair or delete started is dead: its claim (kept alive for an hour) has lapsed. */
    const lapseChain = async (connectionId: string): Promise<void> => {
        await harness.run(async (ctx: any) => await releaseClaim(ctx, "messenger-clearing-job", connectionId));
    };

    const sweepOnce = async (): Promise<void> => {
        await harness.run(async (ctx: any) => await ctx.runMutation(resumeDeliveryClearing, {}));
    };

    const sweepUntilDone = async (): Promise<void> => {
        await sweepOnce();

        while (state.followUps.length > 0) {
            await runNext();
        }
    };

    /** The owner pairs a new contact and picks the connection for a routine and a task. */
    const pairAgainAndChoose = async (connectionId: string) => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.patch("messengerConnections", connectionId, { direct: true, platformChatId: "chat-2", platformUserId: "contact-2" }),
        );

        const chosenTrigger = await trigger();
        const chosenTask = await task();

        await as(OWNER).mutation(setTriggerDelivery as never, { connectionId, triggerId: chosenTrigger } as never);
        await as(OWNER).mutation(setTaskDelivery as never, { connectionId, taskId: chosenTask } as never);

        return { chosenTask, chosenTrigger };
    };

    it("leaves a new choice alone when a clearing job queued earlier runs after the cleanup finished and the contact paired again", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        // The unpair queued a job; before it runs the housekeeping sweep finishes the cleanup, and the owner pairs again and chooses.
        const stale = state.followUps.shift()!;

        await lapseChain(connectionId);
        await sweepUntilDone();
        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
        expect(await isMarked(connectionId)).toBe(false);

        const { chosenTask, chosenTrigger } = await pairAgainAndChoose(connectionId);

        await harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, stale.args));

        expect(await row("triggers", chosenTrigger)).toMatchObject({ deliverTo: connectionId });
        expect(await row("tasks", chosenTask)).toMatchObject({ deliverTo: connectionId });
        expect(state.followUps).toEqual([]);
    });

    it("leaves a later unpairing alone when a job of an earlier one runs: each clearing is its own episode", async () => {
        const connectionId = await connection();
        const first = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        const stale = state.followUps.shift()!;
        const firstEpisode = await episodeOf(connectionId);

        await lapseChain(connectionId);
        await sweepUntilDone();
        await pairAgainAndChoose(connectionId);

        // Another unpairing, with more than a batch to clear, is under way under its own marker.
        const second = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        const secondEpisode = await episodeOf(connectionId);
        const before = await left(second);

        expect(secondEpisode).not.toBeUndefined();
        expect(secondEpisode).not.toBe(firstEpisode);

        await harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, stale.args));

        // Nothing moved, and the later episode keeps its marker and its own queued job.
        expect(await left(second)).toEqual(before);
        expect(await episodeOf(connectionId)).toBe(secondEpisode);
        expect(state.followUps).toHaveLength(1);

        await finishInBackground(second);

        expect(await left(second)).toEqual({ tasks: 0, triggers: 0 });
        expect(await left(first)).toEqual({ tasks: 0, triggers: 0 });
        expect(await isMarked(connectionId)).toBe(false);
    });

    it("does nothing for a job that names no episode when its connection still exists, and still clears a deleted connection's references", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, 2);

        await harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, { connectionId, userId: OWNER }));
        expect(await left(ids)).toEqual({ tasks: 2, triggers: 2 });

        await harness.run(async (ctx: any) => await ctx.db.delete("messengerConnections", connectionId));
        await harness.run(async (ctx: any) => await ctx.runMutation(clearConnectionDelivery, { connectionId, userId: OWNER }));
        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
    });

    const tombstones = async (): Promise<number> => {
        const found = await harness.run(async (ctx: any) => await ctx.db.messengerClearings.findMany({ limit: 100 }));

        return found.page.length;
    };

    it("keeps a record of a deleted connection until both sets of settings are empty, and a delete that finishes at once leaves none", async () => {
        const quick = await connection({ platform: "slack" });

        await trigger({ deliverTo: quick });
        await as(OWNER).mutation(deleteConnection as never, { connectionId: quick } as never);
        expect(await tombstones()).toBe(0);
        expect(state.followUps).toEqual([]);

        const connectionId = await connection();
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(deleteConnection as never, { connectionId } as never);

        // The row is gone, so the record is what is left to find: it stays while routines or tasks still name the connection.
        expect(await tombstones()).toBe(1);

        const steps: { left: { tasks: number; triggers: number }; records: number }[] = [];

        while (state.followUps.length > 0) {
            await runNext();
            steps.push({ left: await left(ids), records: await tombstones() });
        }

        expect(steps).toEqual([
            { left: { tasks: EXTRA, triggers: 0 }, records: 1 },
            { left: { tasks: 0, triggers: 0 }, records: 0 },
        ]);
    });

    it("finishes the cleanup of a deleted connection from the sweep when its job gave up, and removes the record", async () => {
        const connectionId = await connection();
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(deleteConnection as never, { connectionId } as never);

        // The scheduler gave up: the row is gone and nothing runs, so only the record can lead the sweep to the settings.
        state.followUps.length = 0;
        expect(await left(ids)).toEqual({ tasks: COUNT, triggers: EXTRA });
        expect(await tombstones()).toBe(1);

        await lapseChain(connectionId);
        await sweepOnce();
        expect(state.followUps).toHaveLength(1);
        expect(state.followUps[0]?.args).toEqual({ connectionId, userId: OWNER });

        while (state.followUps.length > 0) {
            await runNext();
        }

        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
        expect(await tombstones()).toBe(0);
    });

    it("schedules each marked connection's cleanup in a job of its own and clears nothing itself, however many are marked, and does not double-schedule", async () => {
        const MARKED = 4;
        const connections: { connectionId: string; ids: { tasks: string[]; triggers: string[] } }[] = [];

        for (let index = 0; index < MARKED; index += 1) {
            const connectionId = await connection({ deliveryClearing: true, deliveryClearingEpisode: 1000 + index, platform: "slack" });

            connections.push({ connectionId, ids: await naming(connectionId, COUNT) });
        }

        await sweepOnce();

        // One job a connection, each with its own episode; no row was cleared by the sweep, so no budget was spent in it.
        expect(state.followUps.map((followUp) => String(followUp.args.connectionId)).toSorted(byText)).toEqual(
            connections.map((entry) => entry.connectionId).toSorted(byText),
        );
        expect(state.followUps.map((followUp) => Number(followUp.args.episode)).toSorted((one, other) => one - other)).toEqual([1000, 1001, 1002, 1003]);

        for (const entry of connections) {
            expect(await left(entry.ids)).toEqual({ tasks: COUNT, triggers: COUNT });
        }

        // Swept again while those jobs are alive: nothing more is scheduled.
        await sweepOnce();
        await sweepOnce();
        expect(state.followUps).toHaveLength(MARKED);

        // Each job runs in a transaction of its own and ends its connection's cleanup.
        while (state.followUps.length > 0) {
            await runNext();
        }

        for (const entry of connections) {
            expect(await left(entry.ids)).toEqual({ tasks: 0, triggers: 0 });
            expect(await isMarked(entry.connectionId)).toBe(false);
        }
    });

    it("does not start a second chain beside the one an unpairing just started", async () => {
        const connectionId = await connection();

        await naming(connectionId, COUNT);
        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);
        expect(state.followUps).toHaveLength(1);

        await sweepOnce();
        await sweepOnce();

        expect(state.followUps).toHaveLength(1);
    });

    /** A connection left marked by a clearing job that gave up long ago: no chain of jobs is alive (its claim lapsed). */
    const staleMarked = async (fields: Record<string, unknown> = {}) =>
        await connection({
            deliveryClearing: true,
            deliveryClearingEpisode: 7,
            direct: undefined,
            platformChatId: undefined,
            platformUserId: undefined,
            ...fields,
        });

    it("restarts a stale clearing from the owner's next unpairing, which succeeds, and answers CONFLICT only while a chain is alive", async () => {
        const connectionId = await staleMarked();
        const ids = await naming(connectionId, COUNT);

        // Nothing is running for it: this request is not turned away, it starts the clearing again, as a new episode.
        const issued = (await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never)) as { pairingCode: string };
        const restarted = await episodeOf(connectionId);

        // The code in the answer is the one the connection now holds, and the queued job carries the episode the marker holds.
        const held = await row("messengerConnections", connectionId);

        expect(held?.pairingCodeHash).toBe(await hashPairingCode(issued.pairingCode));
        expect(restarted).toEqual(expect.any(Number));
        expect(restarted).not.toBe(7);
        expect(state.followUps).toHaveLength(1);
        expect(state.followUps[0]?.args).toEqual({ connectionId, episode: restarted, userId: OWNER });
        expect(await isMarked(connectionId)).toBe(true);

        // Its chain is alive now, so another request waits.
        await expect(as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(state.followUps).toHaveLength(1);

        await finishInBackground(ids);

        expect(await left(ids)).toEqual({ tasks: 0, triggers: 0 });
        expect(await isMarked(connectionId)).toBe(false);
    });

    it("restarts a stale clearing from a pairing attempt, which is still refused, and adds nothing while its chain is alive", async () => {
        const connectionId = await staleMarked({ pairingCodeExpiresAt: Date.now() + 60_000, pairingCodeHash: await hashPairingCode("AAAA-BBBB") });
        const ids = await naming(connectionId, COUNT);
        const redeem = async () =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(pairConnection, {
                        codeHash: await hashPairingCode("AAAA-BBBB"),
                        connectionId,
                        direct: true,
                        platformChatId: "chat-9",
                        platformUserId: "contact-9",
                    }),
            );

        await expect(redeem()).resolves.toBe(false);
        expect(state.followUps).toEqual([{ args: { connectionId, episode: 7, userId: OWNER }, delayMs: 0, retry: CLEARING_RETRY, shardKey: OWNER }]);

        await expect(redeem()).resolves.toBe(false);
        expect(state.followUps).toHaveLength(1);

        await finishInBackground(ids);
        await expect(redeem()).resolves.toBe(true);
    });

    it("starts nothing from a pairing attempt that does not hold the connection's valid code", async () => {
        const live = await staleMarked({ pairingCodeExpiresAt: Date.now() + 60_000, pairingCodeHash: await hashPairingCode("AAAA-BBBB") });
        const expired = await staleMarked({ pairingCodeExpiresAt: 1, pairingCodeHash: await hashPairingCode("AAAA-BBBB") });
        const uncoded = await staleMarked();
        const attempt = async (connectionId: string, code: string) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(pairConnection, {
                        codeHash: await hashPairingCode(code),
                        connectionId,
                        direct: true,
                        platformChatId: "chat-9",
                        platformUserId: "contact-9",
                    }),
            );

        await expect(attempt(live, "WRONG-CODE")).resolves.toBe(false);
        await expect(attempt(expired, "AAAA-BBBB")).resolves.toBe(false);
        await expect(attempt(uncoded, "AAAA-BBBB")).resolves.toBe(false);
        expect(state.followUps).toEqual([]);
    });

    it("reaches every record of a deleted connection's cleanup, however many are skipped before it: the least recently looked at first", async () => {
        const LIVE = 110;
        const DEAD = 20;
        const created: string[] = await harness.run(
            async (ctx: any) =>
                await ctx.db.messengerConnections.insertMany(
                    Array.from({ length: LIVE + DEAD }, () => {
                        return { connectedAt: 1, platform: "telegram", status: "active", userId: OWNER };
                    }),
                    { limit: LIVE + DEAD },
                ),
        );

        await harness.run(async (ctx: any) => {
            await ctx.db.messengerClearings.insertMany(
                created.map((connectionId, index) => {
                    // The ones with a live chain were looked at longest ago, in order; the others were never looked at after them.
                    return { attemptedAt: index < LIVE ? index + 1 : 1000, connectionId, userId: OWNER };
                }),
                { limit: LIVE + DEAD },
            );

            // The first LIVE of them have a chain that is alive, so the sweep skips them (and stays out of the way of a failing one).
            await ctx.db.idempotencyClaims.insertMany(
                created.slice(0, LIVE).map((key) => {
                    return { claimedAt: Date.now(), expiresAt: Date.now() + 3_600_000, key, scope: "messenger-clearing-job", userId: OWNER };
                }),
                { limit: LIVE },
            );
        });

        // One sweep looks at 100 records: all alive, so none is scheduled, and each goes to the back of the line.
        await sweepOnce();
        expect(state.followUps).toEqual([]);

        // The next reaches the rest: the last ten that are alive, and every one of those that need a job.
        await sweepOnce();
        expect(state.followUps.map((followUp) => String(followUp.args.connectionId)).toSorted(byText)).toEqual(created.slice(LIVE).toSorted(byText));
    });

    it("resumes a clearing job that used up its retries, from the shard's housekeeping, and never lifts the marker before the last batch", async () => {
        const connectionId = await connection();
        const other = await connection({ platform: "slack", status: "active" });
        const ids = await naming(connectionId, COUNT);

        await as(OWNER).mutation(regeneratePairingCode as never, { connectionId } as never);

        // The scheduler gave up: nothing is running, and the marker is still on, so the connection is stuck.
        state.followUps.length = 0;
        expect(await isMarked(connectionId)).toBe(true);
        expect(await left(ids)).toEqual({ tasks: COUNT, triggers: EXTRA });

        const seen: { left: { tasks: number; triggers: number }; marked: boolean }[] = [];

        // Its chain is alive for an hour after it started, so a sweep within that hour leaves it be; later it picks it up.
        await sweepOnce();
        expect(state.followUps).toEqual([]);

        await lapseChain(connectionId);
        await sweepOnce();

        // The sweep itself clears nothing: it asks for a job of its own for the connection.
        seen.push({ left: await left(ids), marked: await isMarked(connectionId) });
        expect(state.followUps).toHaveLength(1);

        while (state.followUps.length > 0) {
            await runNext();
            seen.push({ left: await left(ids), marked: await isMarked(connectionId) });
        }

        // The marker stays on exactly as long as a setting is left, and comes off with the last batch.
        expect(seen).toEqual([
            { left: { tasks: COUNT, triggers: EXTRA }, marked: true },
            { left: { tasks: EXTRA, triggers: 0 }, marked: true },
            { left: { tasks: 0, triggers: 0 }, marked: false },
        ]);
        expect(await row("messengerConnections", other)).not.toHaveProperty("deliveryClearing");

        // Nothing marked, nothing to do.
        await sweepOnce();
        expect(state.followUps).toEqual([]);
    });
});

describe("clearWithinBudget", () => {
    it("stops after the rows one mutation may change, and says more may be left", async () => {
        let cleared = 0;

        await expect(
            clearWithinBudget(
                async () => {
                    return { small: true };
                },
                async () => {
                    cleared += 1;
                },
            ),
        ).resolves.toBe(false);
        expect(cleared).toBe(CLEAR_MAX_ROWS);
    });

    it("counts bytes, not characters: prompt text in another script is three bytes a character", async () => {
        let cleared = 0;

        await expect(
            clearWithinBudget(
                async () => {
                    return { prompt: "\u{6F22}".repeat(Math.ceil(CLEAR_MAX_BYTES / 6)) };
                },
                async () => {
                    cleared += 1;
                },
            ),
        ).resolves.toBe(false);
        expect(cleared).toBe(1);
    });

    it("stops after the bytes one mutation may read and write, however few rows that is", async () => {
        let cleared = 0;

        await expect(
            clearWithinBudget(
                async () => {
                    return { blob: "x".repeat(CLEAR_MAX_BYTES / 2) };
                },
                async () => {
                    cleared += 1;
                },
            ),
        ).resolves.toBe(false);
        expect(cleared).toBe(1);
    });

    it("says none is left once the read finds none", async () => {
        const rows = [{ id: 1 }, { id: 2 }];

        await expect(
            clearWithinBudget(
                async () => rows.shift() ?? null,
                async () => {},
            ),
        ).resolves.toBe(true);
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
