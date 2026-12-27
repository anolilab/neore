/**
 * What a pause of a bot or of everything keeps, and what its end starts again: held trigger runs (deduped and capped),
 * goals, evals, queued sub-agent runs past one page, a deleted bot's work, and the replies it holds past their expiry.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { claimPausedNotice } from "../messenger/functions";
import { cancelHeldRuns } from "../sub-agents/functions";
import { eraseTriggersForUser, collectTriggerRunsForExport } from "../triggers/gdpr";
import { deleteHeldTriggerRuns, holdTriggerRun, MAX_HELD_RUNS_PER_TRIGGER, pruneExpiredHeldRuns } from "../triggers/held-runs";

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

const { getPauseState, setEverythingPaused } = await import("./pause-scope");
const { continueRelease, RELEASE_STALLED_MS, sweepPausedReleases } = await import("./pause-release");
const { deleteBot } = await import("../bots/functions");
const { cleanupExpiredStreams } = await import("./streaming/persistent/crons");

let harness: ReturnType<typeof lunoraTest>;
let owner: string;
let thread: string;
let triggerId: string;

const insert = async (table: string, row: Record<string, unknown>) =>
    String(await harness.run(async (ctx: any) => await ctx.db.insert(table as never, row as never)));
const rows = async (table: string) => (await harness.run(async (ctx: any) => await ctx.db.query(table as never).collect())) as any[];
const asOwner = () => harness.withIdentity({ userId: owner } as never);
const pause = async () => await asOwner().mutation(setEverythingPaused as never, { paused: true } as never);
const resume = async () => {
    const { everythingSince } = (await asOwner().query(getPauseState as never, {} as never)) as { everythingSince?: number };

    await asOwner().mutation(setEverythingPaused as never, { paused: false, since: everythingSince } as never);
};
const hold = async (payload: string) =>
    await harness.run(async (ctx: any) => await ctx.runMutation(holdTriggerRun, { args: { payload, triggerId }, triggerId }));
const queuedRun = async (fields: Record<string, unknown> = {}) =>
    await insert("subAgentRuns", {
        createdAt: Date.now(),
        depth: 1,
        mode: "worker",
        parentThreadId: thread,
        status: "queued",
        task: "T",
        updatedAt: Date.now(),
        userId: owner,
        ...fields,
    });
const stream = async (fields: Record<string, unknown> = {}) =>
    await insert("persistentStreams", {
        expiresAt: Date.now() - 1,
        messageId: "prompt",
        status: "streaming",
        streamingConfig: { contentType: "text", model: "test-model" },
        threadId: thread,
        userId: owner,
        ...fields,
    });

beforeEach(async () => {
    enqueued.length = 0;
    harness = lunoraTest(schema as never);
    registerModule(registry, "chat_pause_release", await import("./pause-release"));
    registerModule(registry, "sub_agents_functions", await import("../sub-agents/functions"));
    registerModule(registry, "sandbox_functions", await import("../sandbox/functions"));
    owner = await insert("user", { createdAt: 0, email: "o@example.com", emailVerified: true, name: "O", updatedAt: 0 });
    thread = await insert("threads", { status: "active", title: "Chat", userId: owner });
    triggerId = await insert("triggers", {
        createdAt: 0,
        enabled: true,
        model: "m",
        name: "Hook",
        triggerCount: 0,
        type: "webhook",
        updatedAt: 0,
        userId: owner,
    });
});

afterEach(() => {
    harness.close();
});

describe("held routine runs", () => {
    it("keeps a delivery once, however often it arrives, and no more than the cap", async () => {
        await hold("a");
        await hold("a");

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(1);

        for (let index = 1; index <= MAX_HELD_RUNS_PER_TRIGGER; index += 1) {
            await hold(`b${String(index)}`);
        }

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(MAX_HELD_RUNS_PER_TRIGGER);
        await expect(rows("triggerExecutions")).resolves.toMatchObject([{ status: "filtered" }]);
    });

    it("starts each once when the pause ends, and keeps none", async () => {
        await pause();
        await hold("a");
        await hold("b");
        await resume();

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
    });

    it("stays while its owner is paused", async () => {
        await pause();
        await hold("a");

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(1);
    });

    it("is not kept for an owner who is paused and suspended, so nothing of the suspension runs once both end", async () => {
        await pause();
        await harness.run(async (ctx: any) => await ctx.db.patch("user", owner, { banned: true }));

        await expect(hold("a")).resolves.toBe("suspended");
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
    });

    it("is kept for an owner an organization's directory closed: that pause ends when the account opens again", async () => {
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
                userId: owner,
                userName: "o",
                userNameKey: "o",
            });
            await ctx.db.patch("user", owner, { banned: true });
        });
        await pause();

        await expect(hold("a")).resolves.toBe("held");
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(1);
    });
});

describe("held routine runs with large deliveries", () => {
    let second: string;

    const payload = (index: number) => `{"n":${String(index)},"body":"${"x".repeat(960_000)}"}`;
    const holdOn = async (routine: string, args: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(holdTriggerRun, { args: { triggerId: routine, ...args }, triggerId: routine }));
    const fill = async () => {
        await pause();

        for (const routine of [triggerId, second]) {
            for (let index = 0; index < MAX_HELD_RUNS_PER_TRIGGER; index += 1) {
                await holdOn(routine, { payload: payload(index), webhookPrompt: `prompt ${String(Math.random())}` });
            }
        }
    };
    /** Runs the queued continuations until none is left. */
    const drain = async () => {
        for (let job = enqueued.shift(); job; job = enqueued.shift()) {
            await harness.run(async (ctx: any) => await ctx.runMutation(continueRelease, job as never));
        }
    };

    beforeEach(async () => {
        second = await insert("triggers", {
            createdAt: 0,
            enabled: true,
            model: "m",
            name: "Two",
            triggerCount: 0,
            type: "webhook",
            updatedAt: 0,
            userId: owner,
        });
    });

    it("keeps only what a run frames of each, and a repeat of a delivery once", async () => {
        await fill();
        await holdOn(triggerId, { payload: payload(0), webhookPrompt: "another frame tag" });

        const held = await rows("heldTriggerRuns");

        expect(held).toHaveLength(2 * MAX_HELD_RUNS_PER_TRIGGER);
        expect(held.every((row) => row.args.payload.length === 10_000 && row.args.filtersChecked === true)).toBe(true);
    });

    it("releases them all over queued jobs", async () => {
        await fill();
        enqueued.length = 0;
        await resume();

        await expect(rows("aiUserPreferences")).resolves.toMatchObject([{ releasePendingAt: expect.any(Number) }]);

        await drain();

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
        const [preferences] = await rows("aiUserPreferences");

        expect(preferences.releasePendingAt).toBeUndefined();
    });

    it("starts a release again whose job was lost", async () => {
        await fill();
        await resume();
        enqueued.length = 0;

        const [preferences] = await rows("aiUserPreferences");

        await harness.run(async (ctx: any) => await ctx.db.patch("aiUserPreferences", preferences._id, { releasePendingAt: Date.now() - RELEASE_STALLED_MS }));
        await harness.run(async (ctx: any) => await ctx.runMutation(sweepPausedReleases, {}));
        await drain();

        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
    });

    it("erases them a few per pass, and each routine only after its own", async () => {
        await fill();

        let passes = 0;

        const eraseOnce = async () => (await harness.run(async (ctx: any) => await eraseTriggersForUser(ctx, owner))) as { hasMore: boolean };

        for (let batch = await eraseOnce(); batch.hasMore; batch = await eraseOnce()) {
            passes += 1;
            expect(passes).toBeLessThan(10);
        }

        expect(passes).toBeGreaterThan(0);
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
        await expect(rows("triggers")).resolves.toHaveLength(0);
    });

    it("exports them cut, and drops them with a deleted routine or past the run log's retention", async () => {
        await fill();

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: owner }))) as {
            runs: { payload: string }[];
        };

        expect(exported.runs).toHaveLength(MAX_HELD_RUNS_PER_TRIGGER);
        expect(exported.runs.every((run) => run.payload.length === 10_000)).toBe(true);

        await harness.run(async (ctx: any) => await deleteHeldTriggerRuns(ctx, triggerId as never));
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(MAX_HELD_RUNS_PER_TRIGGER);

        const left = await rows("heldTriggerRuns");

        for (const row of left) {
            await harness.run(async (ctx: any) => await ctx.db.patch("heldTriggerRuns", row._id, { createdAt: 0 }));
        }

        await harness.run(async (ctx: any) => await ctx.runMutation(pruneExpiredHeldRuns, {}));
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(MAX_HELD_RUNS_PER_TRIGGER - 16);
    });

    it("keeps nothing of other people's mail", async () => {
        await expect(holdOn(triggerId, { payload: "mail text", sensitive: true })).resolves.toBe("dropped");
        await expect(rows("heldTriggerRuns")).resolves.toHaveLength(0);
    });

    it("records one skipped row however many are past the cap", async () => {
        for (let index = 0; index < MAX_HELD_RUNS_PER_TRIGGER; index += 1) {
            await holdOn(triggerId, { payload: String(index) });
        }

        await expect(holdOn(triggerId, { payload: "over" })).resolves.toBe("dropped");
        await expect(holdOn(triggerId, { payload: "over again" })).resolves.toBe("dropped");
        await expect(rows("triggerExecutions")).resolves.toHaveLength(1);
    });
});

describe("the end of a pause", () => {
    it("releases past one page, finishing in a queued job", async () => {
        const count = 230;

        await pause();

        for (let index = 0; index < count; index += 1) {
            await queuedRun();
        }

        enqueued.length = 0;
        await resume();

        expect(enqueued.some((job) => job.stage === "runs")).toBe(true);
    });

    it("queues a goal review that waited, and a waiting eval case", async () => {
        const goalId = await insert("threadGoals", {
            costMicrodollars: 0,
            createdAt: 0,
            promptMessageId: "m",
            reviewHeld: 2,
            round: 1,
            status: "active",
            text: "G",
            threadId: thread,
            updatedAt: 0,
            userId: owner,
            verdicts: [],
        });
        const runId = await insert("evalRuns", { caseIds: [], nextIndex: 1, status: "running", userId: owner });

        await pause();
        enqueued.length = 0;
        await resume();

        expect(enqueued).toEqual(expect.arrayContaining([expect.objectContaining({ goalId, round: 2 }), expect.objectContaining({ index: 1, runId })]));
    });
});

describe("a held reply under a pause of everything", () => {
    it("cancels the queued runs it sent when it is stopped or expires, pause or no pause", async () => {
        const streamId = await stream({ pauseHeld: true });
        const run = await queuedRun({ createdAt: Date.now() + 1000 });

        await pause();
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.get("persistentStreams", streamId as never);

            await ctx.db.patch("persistentStreams", streamId as never, { pauseHeld: null, status: "done" });
            await cancelHeldRuns(ctx, row);
        });

        await expect(rows("subAgentRuns")).resolves.toMatchObject([{ _id: run, status: "cancelled" }]);
    });

    it("does not expire while the pause that holds it stands", async () => {
        const streamId = await stream({ pauseScoped: true });

        await pause();
        await harness.run(async (ctx: any) => await ctx.runMutation(cleanupExpiredStreams, {}));

        await expect(rows("persistentStreams")).resolves.toMatchObject([{ _id: streamId, status: "streaming" }]);
    });
});

describe("the messenger notice", () => {
    it("is due once per pause and chat", async () => {
        const claim = async (since: number) =>
            await harness.run(async (ctx: any) => await ctx.runMutation(claimPausedNotice, { since, threadId: thread, userId: owner }));

        await expect(claim(1)).resolves.toBe(true);
        await expect(claim(1)).resolves.toBe(false);
        await expect(claim(2)).resolves.toBe(true);
    });
});

describe("deleting a paused bot", () => {
    it("releases what its pause held, since nothing can resume it", async () => {
        const botId = await insert("bots", {
            computerEnabled: false,
            createdAt: 0,
            instructions: "",
            model: "m",
            name: "B",
            pausedAt: 1,
            updatedAt: 0,
            userId: owner,
        });
        const botThread = await insert("threads", { botId, status: "active", title: "Bot chat", userId: owner });
        const streamId = await stream({ expiresAt: Date.now() + 60_000, pauseRequestedAt: 1, pauseScoped: true, threadId: botThread });
        const runId = await queuedRun({ mode: "run", parentThreadId: botThread });

        await asOwner().mutation(deleteBot as never, { botId } as never);

        const [held] = await rows("persistentStreams");

        expect(held._id).toBe(streamId);
        expect(held).not.toHaveProperty("pauseScoped");
        expect(held).not.toHaveProperty("pauseRequestedAt");
        await expect(rows("subAgentRuns")).resolves.toMatchObject([{ _id: runId, releasedAt: expect.any(Number) }]);
    });
});
