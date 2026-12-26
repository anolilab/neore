/**
 * Pausing one bot or everything (`pause-scope.ts`): running replies are held and released, one the person paused by itself
 * stays paused, and nothing new is claimed meanwhile. Driven against the real schema.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi } from "../../test/registered-api";
import schema from "../schema";
import { claimQueuedRun } from "../sub-agents/functions";
import { ACCOUNT_CLOSED_MESSAGE } from "../tasks/account";
import { pauseScopeOfThread } from "./lib/pause-scope";

const { enqueued, registry } = vi.hoisted(() => {
    return { enqueued: [] as Record<string, unknown>[], registry: new Map<string, unknown>() };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});
vi.mock("../lib/job-queue", () => {
    return {
        enqueueJob: vi.fn(async (_ref: unknown, args: Record<string, unknown>) => {
            enqueued.push(args);
        }),
    };
});

const { getPauseState, pauseClosedAccount, setBotPaused, setEverythingPaused, stopSuspendedAccount } = await import("./pause-scope");
const { claimRound } = await import("../tasks/internal");

let OWNER: string;

let harness: ReturnType<typeof lunoraTest>;
let botId: string;
let botThread: string;
let plainThread: string;

const asOwner = () => harness.withIdentity({ userId: OWNER } as never);
const state = async () => (await asOwner().query(getPauseState as never, { botId } as never)) as { botSince?: number; everythingSince?: number };
/** A pause, or a resume of the pause in force (what the person sees). */
const everything = async (paused: boolean, since?: number) => {
    const current = await state();
    const seen = paused ? undefined : (since ?? current.everythingSince);

    return await asOwner().mutation(setEverythingPaused as never, { paused, ...(seen !== undefined && { since: seen }) } as never);
};
const bot = async (paused: boolean, since?: number) => {
    const current = await state();
    const seen = paused ? undefined : (since ?? current.botSince);

    return await asOwner().mutation(setBotPaused as never, { botId, paused, ...(seen !== undefined && { since: seen }) } as never);
};
const scopeOf = async (threadId: string) => await harness.run(async (ctx: any) => await pauseScopeOfThread(ctx, threadId));
const streamRow = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", id as never));
const insert = async (table: string, row: Record<string, unknown>) =>
    String(await harness.run(async (ctx: any) => await ctx.db.insert(table as never, row as never)));
const stream = async (threadId: string) =>
    await insert("persistentStreams", {
        expiresAt: Date.now() + 60_000,
        messageId: "prompt",
        status: "streaming",
        streamingConfig: { contentType: "text", model: "test-model" },
        threadId,
        userId: OWNER,
    });

beforeEach(async () => {
    enqueued.length = 0;
    harness = lunoraTest(schema as never);
    OWNER = await insert("user", { createdAt: 0, email: "o@example.com", emailVerified: true, name: "O", updatedAt: 0 });
    botId = await insert("bots", { computerEnabled: false, createdAt: 0, instructions: "", model: "test-model", name: "B", updatedAt: 0, userId: OWNER });
    botThread = await insert("threads", { botId, status: "running", title: "Bot chat", userId: OWNER });
    plainThread = await insert("threads", { status: "running", title: "Chat", userId: OWNER });
});

afterEach(() => {
    harness.close();
});

describe("a suspended account", () => {
    const stop = async () => await harness.run(async (ctx: any) => await ctx.runMutation(stopSuspendedAccount, { userId: OWNER }));

    it("has its running replies stopped, not another person's or one that waits, and nothing of its own paused", async () => {
        const waiting = await insert("threads", { status: "running", title: "Waiting", userId: OWNER });
        const visited = await stream(botThread);
        const paused = await stream(waiting);

        await stream(plainThread);
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("persistentStreams", visited, { userId: "guest" });
            await ctx.db.patch("persistentStreams", paused, {
                pause: {
                    from: "prompt",
                    id: "p1",
                    reason: "rate_limit",
                    retryAt: 1,
                    run: {
                        messageId: "prompt",
                        streamId: paused,
                        streamingConfig: { contentType: "text", model: "test-model" },
                        threadId: waiting,
                        userId: OWNER,
                    },
                    status: 429,
                },
            });
        });

        // Lifted before the job ran: nothing to stop.
        await stop();
        expect(enqueued).toStrictEqual([]);

        await harness.run(async (ctx: any) => await ctx.db.patch("user", OWNER, { banned: true }));
        await stop();

        expect(enqueued).toStrictEqual([{ messageId: "prompt", onlyNamed: true, threadId: plainThread }]);
        await expect(state()).resolves.toStrictEqual({});
    });
});

describe("the sign-ins of a suspended account", () => {
    const PAGE = 10;
    const signIns = async (userId: string) =>
        await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.session.findMany({ where: { userId } });

            return page.length;
        });
    /** Runs the job; whether it asked for another run. */
    const stop = async (): Promise<boolean> => {
        enqueued.length = 0;
        await harness.run(async (ctx: any) => await ctx.runMutation(stopSuspendedAccount, { userId: OWNER }));

        return enqueued.length > 0;
    };
    const signIn = async (userId: string, count: number) => {
        for (let index = 0; index < count; index += 1) {
            await insert("session", { createdAt: 1, expiresAt: 9_999_999_999_999, token: `${userId}-${String(index)}`, updatedAt: 1, userId });
        }
    };

    beforeEach(async () => {
        await signIn(OWNER, 2 * PAGE + 5);
        await signIn("someone-else", 1);
        await harness.run(async (ctx: any) => await ctx.db.patch("user", OWNER, { banned: true }));
    });

    it("end a page a run until none is left, and no other person's do", async () => {
        const left: number[] = [];

        while (await stop()) {
            left.push(await signIns(OWNER));
        }

        expect(left).toStrictEqual([PAGE + 5, 5, 0]);
        await expect(signIns("someone-else")).resolves.toBe(1);
    });

    it("cost one run a bounded number of database statements", async () => {
        await warmGlobalDb(harness);

        const { cost } = await measureDb(stop);

        // The account and the page, then read, delete and history row for each session of it, however many more there are.
        expect(cost.global).toBe(2 + 3 * PAGE);
    });

    it("stay from the moment the suspension is lifted", async () => {
        await stop();
        await harness.run(async (ctx: any) => await ctx.db.patch("user", OWNER, { banned: false }));

        await expect(stop()).resolves.toBe(false);
        await expect(signIns(OWNER)).resolves.toBe(PAGE + 5);
    });
});

describe("pausing a bot", () => {
    it("covers its own chats only, asks their replies to stop, and lifts the request on resume", async () => {
        const inBot = await stream(botThread);
        const elsewhere = await stream(plainThread);

        await bot(true);

        await expect(scopeOf(botThread)).resolves.toBe("bot");
        await expect(scopeOf(plainThread)).resolves.toBeUndefined();
        await expect(streamRow(inBot)).resolves.toMatchObject({ pauseRequestedAt: expect.any(Number), pauseScoped: true });
        await expect(streamRow(elsewhere)).resolves.not.toHaveProperty("pauseRequestedAt");

        await bot(false);

        await expect(scopeOf(botThread)).resolves.toBeUndefined();
        await expect(streamRow(inBot)).resolves.not.toHaveProperty("pauseRequestedAt");
    });

    it("is refused for someone else's bot", async () => {
        await expect(harness.withIdentity({ userId: "stranger" } as never).mutation(setBotPaused as never, { botId, paused: true } as never)).rejects.toThrow(
            "Bot not found",
        );
        await expect(scopeOf(botThread)).resolves.toBeUndefined();
    });
});

describe("pausing everything", () => {
    it("holds queued delegated work and releases it on resume", async () => {
        const childThreadId = await insert("threads", { status: "active", title: "Child", userId: OWNER });
        const runId = await insert("subAgentRuns", {
            childThreadId,
            createdAt: Date.now(),
            depth: 1,
            mode: "worker",
            parentThreadId: plainThread,
            status: "queued",
            task: "T",
            updatedAt: Date.now(),
            userId: OWNER,
        });

        await everything(true);

        await expect(harness.run(async (ctx: any) => await claimQueuedRun(ctx, runId as never))).resolves.toBeNull();
        await expect(state()).resolves.toStrictEqual({ everythingSince: expect.any(Number) });

        await everything(false);

        await expect(scopeOf(plainThread)).resolves.toBeUndefined();
    });

    it("keeps a bot's reply held while everything is still paused", async () => {
        const inBot = await stream(botThread);

        await bot(true);
        await everything(true);
        await bot(false);

        await expect(streamRow(inBot)).resolves.toMatchObject({ pauseScoped: true });
    });

    it("never releases a reply the person paused by itself", async () => {
        const own = await stream(plainThread);

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", own as never, { pauseRequestedAt: 1 }));
        await everything(true);
        await everything(false);

        await expect(streamRow(own)).resolves.toMatchObject({ pauseRequestedAt: 1 });
    });
});

describe("the rules of a pause", () => {
    const queuedRun = async (fields: Record<string, unknown> = {}) =>
        await insert("subAgentRuns", {
            childThreadId: await insert("threads", { status: "active", title: "Child", userId: OWNER }),
            createdAt: Date.now() - 60_000,
            depth: 1,
            parentThreadId: botThread,
            status: "queued",
            task: "T",
            updatedAt: Date.now(),
            userId: OWNER,
            ...fields,
        });
    const runRow = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("subAgentRuns", id as never));

    it("holds every queued run of the bot's chats, the owner's direct ones too, and gives a released one a new window", async () => {
        const earlier = await queuedRun();
        const direct = await queuedRun({ dispatchedBy: "user", mode: "worker" });

        await bot(true);

        for (const id of [earlier, direct]) {
            await expect(harness.run(async (ctx: any) => await claimQueuedRun(ctx, id as never))).resolves.toBeNull();
        }

        enqueued.length = 0;
        await bot(false);

        await expect(runRow(earlier)).resolves.toMatchObject({ releasedAt: expect.any(Number) });
        expect(enqueued.map((job) => job.runId)).toContain(earlier);
    });

    it("ignores a resume of a pause the person has since ended and started again", async () => {
        await everything(true);

        const { everythingSince } = await state();

        await everything(false);
        // A later pause has a later time.
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 2);
        });
        await everything(true);

        await expect(everything(false, everythingSince)).resolves.toStrictEqual({ applied: false });
        await expect(scopeOf(plainThread)).resolves.toBe("all");
    });

    it("leaves a collaborator's own run alone under a pause of everything, but not under the bot's", async () => {
        await everything(true);

        await expect(harness.run(async (ctx: any) => await pauseScopeOfThread(ctx, botThread, "guest-1"))).resolves.toBeUndefined();

        await bot(true);

        await expect(harness.run(async (ctx: any) => await pauseScopeOfThread(ctx, botThread, "guest-1"))).resolves.toBe("bot");
    });

    it("leaves a wait that only the person can end as it is", async () => {
        const waiting = await stream(plainThread);
        const pause = {
            from: "m",
            id: "w1",
            reason: "rate_limit",
            retryAt: 1,
            run: { messageId: "m", streamId: waiting, streamingConfig: { contentType: "text", model: "m" }, threadId: plainThread, userId: OWNER },
            status: 429,
        };

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", waiting as never, { pause, pauseAwaitsPerson: true }));
        await everything(true);
        await everything(false);

        await expect(streamRow(waiting)).resolves.not.toHaveProperty("pauseHeld");
        expect(enqueued).toHaveLength(0);
    });

    it("is refused to a guest, who has no lasting work to hold", async () => {
        const guest = await insert("user", { createdAt: 0, email: "g@example.com", emailVerified: true, isAnonymous: true, name: "G", updatedAt: 0 });

        await expect(harness.withIdentity({ userId: guest } as never).mutation(setEverythingPaused as never, { paused: true } as never)).rejects.toThrow(
            "needs an account",
        );
    });
});

describe("who else a pause of a bot reaches", () => {
    it("tells a collaborator the owner paused the bot, and only where they may read the chat", async () => {
        const guest = await insert("user", { createdAt: 0, email: "c@example.com", emailVerified: true, name: "C", updatedAt: 0 });
        const stateOfGuest = async () => await harness.withIdentity({ userId: guest } as never).query(getPauseState as never, { threadId: botThread } as never);

        await bot(true);

        await expect(stateOfGuest()).resolves.toStrictEqual({});

        await insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId: botThread, userId: guest });

        await expect(stateOfGuest()).resolves.toStrictEqual({ byOwner: true });
    });

    it("holds a task that would continue in the paused bot's chat", async () => {
        const taskId = await insert("tasks", {
            activeCycle: "c1",
            attemptCount: 0,
            createdAt: 0,
            dependsOn: [],
            description: "",
            lastRunThreadId: botThread,
            runDestination: "continue_thread",
            status: "queued",
            title: "T",
            updatedAt: Date.now(),
            userId: OWNER,
        });

        await bot(true);

        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(claimRound, { cycle: "c1", origin: "manual", round: 0, taskId })),
        ).resolves.toBeNull();
        await expect(harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId as never))).resolves.toMatchObject({ status: "queued" });
    });
});

describe("an account an organization's directory closed", () => {
    beforeEach(async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("organization", { _id: "org-1", createdAt: 1, name: "Acme", slug: "acme" }, { allowExplicitId: true });
            await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId: "org-1", token: "t", verifiedDomain: "acme.com" });
            await ctx.db.insert("scimUsers", {
                active: false,
                address: "o@acme.com",
                createdAt: 1,
                domain: "acme.com",
                organizationId: "org-1",
                updatedAt: 1,
                userId: OWNER,
                userName: "o",
                userNameKey: "o",
            });
        });
    });

    it("holds the replies that can be held, and stops the others", async () => {
        const group = await insert("threads", {
            groupChat: { mode: "supervisor", participants: [{ addedAt: 1, skillId: "s1" }] },
            status: "running",
            title: "Group",
            userId: OWNER,
        });
        const held = await stream(plainThread);

        await stream(group);

        await harness.run(async (ctx: any) => await ctx.runMutation(pauseClosedAccount, { userId: OWNER }));

        await expect(streamRow(held)).resolves.toMatchObject({ pauseScoped: true, status: "streaming" });
        expect(enqueued).toStrictEqual([{ messageId: "prompt", onlyNamed: true, threadId: group }]);
        await expect(harness.run(async (ctx: any) => await ctx.db.get("threads", group as never))).resolves.toMatchObject({
            groupChat: { stopRequestedAt: expect.any(Number) },
        });
    });

    it("ends a queued sub-agent run that no pause holds, since none may come to release it", async () => {
        const runId = await insert("subAgentRuns", {
            createdAt: Date.now(),
            depth: 1,
            parentThreadId: plainThread,
            status: "queued",
            task: "Look it up",
            updatedAt: Date.now(),
            userId: OWNER,
        });

        await expect(harness.run(async (ctx: any) => await claimQueuedRun(ctx, runId as never))).resolves.toBeNull();
        await expect(harness.run(async (ctx: any) => await ctx.db.get("subAgentRuns", runId as never))).resolves.toMatchObject({
            error: ACCOUNT_CLOSED_MESSAGE,
            status: "failed",
        });
    });

    it("keeps a queued task for when the person is back, also before the pause has been set", async () => {
        const taskId = await insert("tasks", {
            activeCycle: "c1",
            attemptCount: 0,
            createdAt: 0,
            dependsOn: [],
            description: "",
            status: "queued",
            title: "T",
            updatedAt: Date.now(),
            userId: OWNER,
        });

        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(claimRound, { cycle: "c1", origin: "manual", round: 0, taskId })),
        ).resolves.toBeNull();
        await expect(harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId as never))).resolves.toMatchObject({
            activeCycle: "c1",
            status: "queued",
        });
    });
});
