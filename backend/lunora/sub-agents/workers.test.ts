/**
 * Workers: a sub-agent thread that outlives one run. Driven against the real schema —
 * one thread for every dispatch, the dispatch claim taken before the rate limit, the
 * charge at the claim (once), and the tool subset rule.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { ACCOUNT_CLOSED_MESSAGE } from "../tasks/account";
import type { WorkerRunArgs } from "./functions";
import {
    admitSubAgentRun,
    admitWorkerRun,
    cancelHeldRuns,
    cancelSubAgentRunsForStop,
    claimQueuedRun,
    createRun,
    finishRun,
    isWorkerThread,
    messageWorker,
} from "./functions";
import { intersectWithLeadTools, SUB_AGENT_MAX_CONCURRENT, SUB_AGENT_MAX_TOOLS } from "./logic";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let userId: string;
let leadId: string;

const insertUser = async (fields: Record<string, unknown> = {}) =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: `u${String(Math.random())}@example.com`,
                emailVerified: true,
                name: "U",
                updatedAt: 0,
                ...fields,
            }),
    )) as string;

/** Makes `member` a member of `organizationId`: a run in an organization its owner left is refused before it is charged. */
const joinOrganization = async (member: string, organizationId: string) =>
    await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: member }));

const insertThread = async (owner: string, fields: Record<string, unknown> = {}) =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: owner, ...fields }))) as string;

/** `admitWorkerRun` as a lead's tool call: the call id is the dedupe key. */
const dispatch = async (overrides: Partial<WorkerRunArgs> = {}) =>
    await harness.run(async (ctx: any) => await admitWorkerRun(ctx, { parentThreadId: leadId, task: "Research the topic", userId, ...overrides }));

const create = async (overrides: Partial<WorkerRunArgs> = {}) => {
    const result = await dispatch({ name: "Researcher", toolCallId: "call-create", ...overrides });

    if ("error" in result) {
        throw new Error(result.error);
    }

    return result;
};

const ONLY_OWNER = /Only the owner/u;
const MISSING_TOOL = /shellExecution/u;
const FAN_OUT_CAP = /At most 3/u;
const LIFETIME_CAP = /at most 5 sub-agents of its own/u;
const DAILY_LIMIT = /daily limit/u;
const LEFT_ORGANIZATION = /no longer a member of the organization/u;

const runs = async () => (await harness.run(async (ctx: any) => await ctx.db.query("subAgentRuns").collect())) as any[];
const rateLimitKeys = async () =>
    ((await harness.run(async (ctx: any) => await ctx.db.query("rateLimits").collect())) as { key: string }[]).map((row) => decodeURIComponent(row.key));
const messagesIn = async (id: string) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", id))
                .collect(),
    );
const claim = async (runId: string) => await harness.run(async (ctx: any) => await claimQueuedRun(ctx, runId as never));
const finish = async (runId: string) => await harness.run(async (ctx: any) => await finishRun(ctx, runId as never, { kind: "succeeded", result: "done" }));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    userId = await insertUser();
    leadId = await insertThread(userId);
});

afterEach(() => {
    harness.close();
});

describe("creating a worker", () => {
    it("creates the child thread with the first run, linked under the lead, charging nothing", async () => {
        const { created, run } = await create({ parentModel: "gpt-4o-mini" });

        expect(created).toBe(true);
        expect(run).toMatchObject({ depth: 1, mode: "worker", parentThreadId: leadId, runner: { kind: "headless" }, status: "queued", userId });

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", run.childThreadId));

        expect(thread).toMatchObject({ status: "active", tags: ["sub-agent", "worker"], title: "Researcher", userId });

        const relationships = await harness.run(async (ctx: any) => await ctx.db.query("threadRelationships").collect());

        expect(relationships).toHaveLength(1);
        expect(relationships[0]).toMatchObject({ branchType: "subagent", parentThreadId: leadId, threadId: run.childThreadId });

        const keys = await rateLimitKeys();

        expect(keys.some((key) => key.includes("subAgents/run:free"))).toBe(true);
        expect(keys.some((key) => key.includes("chat/dailyText") || key.includes("tasks/dailyRuns"))).toBe(false);
        expect(await harness.run(async (ctx: any) => await isWorkerThread(ctx, run.childThreadId!))).toBe(true);
    });

    it("refuses a lead the caller does not own", async () => {
        const stranger = await insertUser();

        expect(await dispatch({ toolCallId: "call-x", userId: stranger })).toMatchObject({ error: expect.stringMatching(ONLY_OWNER), kind: "other" });
        expect(await runs()).toHaveLength(0);
    });

    it("refuses a tool the lead lacks, and charges nothing for the refusal", async () => {
        const result = await dispatch({ leadTools: ["webSearch"], toolAllowlist: ["webSearch", "shellExecution"], toolCallId: "call-tools" });

        expect(result).toMatchObject({ error: expect.stringMatching(MISSING_TOOL), kind: "other" });
        expect(await runs()).toHaveLength(0);
        expect(await rateLimitKeys()).toHaveLength(0);
    });

    it("stores the lead's tools when none are requested, and only the requested ones when they are a subset", async () => {
        const all = await create({ leadTools: ["dateTime", "webSearch"] });

        expect(all.run.toolAllowlist).toStrictEqual(["dateTime", "webSearch"]);

        const some = await create({ leadTools: ["dateTime", "webSearch"], toolAllowlist: ["webSearch"], toolCallId: "call-2" });

        expect(some.run.toolAllowlist).toStrictEqual(["webSearch"]);
    });

    it("lets a person's request stand when no lead run vouches for it", () => {
        expect(intersectWithLeadTools(["a", "b"], undefined)).toStrictEqual({ tools: ["a", "b"] });
        expect(intersectWithLeadTools(undefined, undefined)).toStrictEqual({ tools: undefined });
    });

    it("stores at most SUB_AGENT_MAX_TOOLS of the lead's tools when none are requested", () => {
        const lead = Array.from({ length: SUB_AGENT_MAX_TOOLS + 10 }, (_, index) => `tool${String(index)}`);

        expect(intersectWithLeadTools(undefined, lead)).toStrictEqual({ tools: lead.slice(0, SUB_AGENT_MAX_TOOLS) });
    });
});

describe("dispatching to a worker", () => {
    it("runs the second dispatch in the same child thread, copying the first run's tools and runner", async () => {
        const first = await create({ leadTools: ["webSearch"], toolAllowlist: ["webSearch"] });

        await claim(first.run._id);
        await finish(first.run._id);

        const second = await dispatch({ childThreadId: first.run.childThreadId, task: "And the second part", toolCallId: "call-2" });

        expect(second).toMatchObject({
            created: true,
            run: { childThreadId: first.run.childThreadId, mode: "worker", runner: { kind: "headless" }, toolAllowlist: ["webSearch"] },
        });
        expect(await runs()).toHaveLength(2);

        const threads = await harness.run(async (ctx: any) => await ctx.db.query("threads").collect());

        // The lead and the one worker thread.
        expect(threads).toHaveLength(2);
    });

    it("keeps the worker's organization on a follow-up that names none, so the follow-up is capped as the first run was", async () => {
        await joinOrganization(userId, "org-x");

        const first = await create({ organizationId: "org-x", toolCallId: "call-org-1" });
        const second = await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-org-2" });

        expect(second).toMatchObject({ run: { organizationId: "org-x" } });
    });

    // The follow-up's stored organization is what `runSubAgent` hands to `runHeadlessAgent`, whose tool assembly caps by
    // it (`headless-run.test.ts`, `run-permission-cap.test.ts`). This checks the first link: the organization is stored.
    it("stores the run's organization on a follow-up when neither the worker nor the lead thread has one", async () => {
        // Neither thread is stamped: the first run named no organization, and the lead has none.
        const first = await create({ toolCallId: "call-unstamped-1" });

        expect(first.run.organizationId).toBeUndefined();

        await claim(first.run._id);
        await finish(first.run._id);
        await joinOrganization(userId, "org-run");

        const sent = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(messageWorker, {
                    dispatchedBy: "lead",
                    message: "And the second part",
                    organizationId: "org-run",
                    parentThreadId: leadId,
                    toolCallId: "call-unstamped-2",
                    userId,
                    workerId: first.run.childThreadId,
                }),
        );

        expect(sent).toMatchObject({ workerId: first.run.childThreadId });

        const allRuns = await runs();
        const followUp = allRuns.find((run) => run._id === sent.runId);

        expect(followUp).toMatchObject({ organizationId: "org-run" });
    });

    // A worker never pauses, but what it delegates belongs to its lead's chain (`runSubAgent` hands the run's source on).
    it("stores the lead's chain on a new worker and on a follow-up the lead sends it", async () => {
        const created = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createRun, {
                    chainSource: "task:t1",
                    dispatchedBy: "lead",
                    name: "Researcher",
                    parentThreadId: leadId,
                    persistent: true,
                    task: "First",
                    toolCallId: "call-chain-1",
                    userId,
                }),
        );

        await claim(created.runId);
        await finish(created.runId);

        const sent = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(messageWorker, {
                    chainSource: "task:t2",
                    dispatchedBy: "lead",
                    message: "Next",
                    parentThreadId: leadId,
                    toolCallId: "call-chain-2",
                    userId,
                    workerId: created.workerId,
                }),
        );
        const allRuns = await runs();
        const byId = new Map(allRuns.map((run) => [run._id, run]));

        expect(byId.get(created.runId)).toMatchObject({ chainSource: "task:t1", mode: "worker" });
        expect(byId.get(sent.runId)).toMatchObject({ chainSource: "task:t2", mode: "worker" });
    });

    it("takes the organization a temporary lead chat was started in, so a turn from another space cannot lift its cap", async () => {
        await joinOrganization(userId, "org-temp");
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", leadId, { capOrganizationId: "org-temp", isTemporary: true }));

        const { run } = await create({ toolCallId: "call-temp" });
        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", run.childThreadId));

        expect(run).toMatchObject({ organizationId: "org-temp" });
        expect(thread).toMatchObject({ organizationId: "org-temp" });
    });

    it("refuses, uncharged, a worker from a temporary lead chat whose starting organization the owner left", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", leadId, { capOrganizationId: "org-left", isTemporary: true }));

        const worker = await dispatch({ name: "Researcher", toolCallId: "call-temp-left" });
        const subAgent = await harness.run(
            async (ctx: any) => await admitSubAgentRun(ctx, { parentThreadId: leadId, task: "Research the topic", toolCallId: "call-temp-sub", userId }),
        );

        expect(worker).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION), kind: "forbidden" });
        expect(subAgent).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION) });
        expect(await runs()).toHaveLength(0);
        expect(await rateLimitKeys()).toHaveLength(0);
    });

    it("refuses a worker run whose owner left its organization, charging nothing", async () => {
        const result = await dispatch({ name: "Researcher", organizationId: "org-left", toolCallId: "call-left" });

        expect(result).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION), kind: "forbidden" });
        expect(await runs()).toHaveLength(0);
        expect(await rateLimitKeys()).toHaveLength(0);
    });

    it("fails a queued run, uncharged, when its owner was suspended while it waited", async () => {
        const { run } = await create({ toolCallId: "call-suspended" });
        const keysBefore = await rateLimitKeys();

        await harness.run(async (ctx: any) => await ctx.db.patch("user", userId, { banned: true }));

        expect(await claim(run._id)).toBeNull();
        const allRuns = await runs();

        expect(allRuns.find((row) => row._id === run._id)).toMatchObject({ error: ACCOUNT_CLOSED_MESSAGE, status: "failed" });
        expect(await rateLimitKeys()).toStrictEqual(keysBefore);
    });

    it("fails a queued worker run, uncharged, when its owner left the organization while it waited", async () => {
        const memberId = await joinOrganization(userId, "org-wait");
        const { run } = await create({ organizationId: "org-wait", toolCallId: "call-wait" });
        const keysBefore = await rateLimitKeys();

        await harness.run(async (ctx: any) => await ctx.db.delete("member", memberId));

        expect(await claim(run._id)).toBeNull();
        const allRuns = await runs();

        expect(allRuns.find((row) => row._id === run._id)).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION), status: "failed" });
        expect(await rateLimitKeys()).toStrictEqual(keysBefore);
    });

    it("refuses a sub-agent whose owner left its organization, charging nothing", async () => {
        const result = await harness.run(
            async (ctx: any) =>
                await admitSubAgentRun(ctx, { organizationId: "org-left", parentThreadId: leadId, task: "Research the topic", toolCallId: "call-sub", userId }),
        );

        expect(result).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION) });
        expect(await rateLimitKeys()).toHaveLength(0);
    });

    it("returns the same run for a redelivered tool call and consumes nothing more", async () => {
        const first = await create();
        const usedKeys = await rateLimitKeys();
        const used = usedKeys.length;
        const again = await dispatch({ name: "Researcher", toolCallId: "call-create" });

        expect(again).toMatchObject({ created: false, run: { _id: first.run._id } });
        expect(await runs()).toHaveLength(1);
        const keysAfter = await rateLimitKeys();

        expect(keysAfter).toHaveLength(used);
    });

    it("takes the claim before the rate limit: a redelivery finds its claim even with the limit spent", async () => {
        const first = await create();

        // Spend the hourly limit; the redelivery must still answer from its claim.
        for (let index = 0; index < 10; index += 1) {
            await dispatch({ name: `W${String(index)}`, toolCallId: `fill-${String(index)}` });
        }

        expect(await dispatch({ name: "Researcher", toolCallId: "call-create" })).toMatchObject({ created: false, run: { _id: first.run._id } });
    });

    it("gives the claim back when the dispatch is refused, so a retry of the same key is judged afresh", async () => {
        const first = await create();

        await claim(first.run._id);

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", first.run.childThreadId, { status: "archived" }));

        const archived = await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-archived" });

        expect(archived).toMatchObject({ kind: "archived" });

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", first.run.childThreadId, { status: "active" }));

        expect(await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-archived" })).toMatchObject({ created: true });
    });

    it("refuses a dispatch to a worker of another lead or another owner as not found", async () => {
        const first = await create();
        const otherLead = await insertThread(userId);
        const stranger = await insertUser();
        const strangerLead = await insertThread(stranger);

        await claim(first.run._id);
        await finish(first.run._id);

        expect(await dispatch({ childThreadId: first.run.childThreadId, parentThreadId: otherLead, toolCallId: "c-a" })).toMatchObject({ kind: "not_found" });
        expect(await dispatch({ childThreadId: first.run.childThreadId, parentThreadId: strangerLead, toolCallId: "c-b", userId: stranger })).toMatchObject({
            kind: "not_found",
        });
    });

    it("counts a message to an existing worker against the concurrent cap, not the lifetime cap", async () => {
        // Premium, so the hourly start limit does not end the loop below first.
        await harness.run(async (ctx: any) => await ctx.db.patch("user", userId, { baseTier: "pro" }));

        const workers = [];

        for (let index = 0; index < SUB_AGENT_MAX_CONCURRENT; index += 1) {
            workers.push(await create({ name: `W${String(index)}`, toolCallId: `c-${String(index)}` }));
        }

        expect(await dispatch({ name: "One too many", toolCallId: "c-over" })).toMatchObject({ error: expect.stringMatching(FAN_OUT_CAP) });

        // Depth 2: a worker's own lead may message its worker more than five times.
        const nested = workers[0]!.run.childThreadId as string;
        const nestedWorker = await create({ parentThreadId: nested, toolCallId: "nested-1" });

        for (let index = 0; index < 7; index += 1) {
            await claim(nestedWorker.run._id);
            await finish(nestedWorker.run._id);

            const again = await dispatch({ childThreadId: nestedWorker.run.childThreadId, parentThreadId: nested, toolCallId: `nested-msg-${String(index)}` });

            expect(again).toMatchObject({ created: true });

            await claim((again as any).run._id);
            await finish((again as any).run._id);
        }
    });

    it("keeps the first run's skill on every later run", async () => {
        const first = await create({ skillSlug: "research" });

        await claim(first.run._id);
        await finish(first.run._id);

        const second = await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-2" });

        expect(second).toMatchObject({ created: true, run: { skillSlug: "research" } });
    });

    it("counts a worker once toward the lifetime cap however many runs it had, for a one-shot sub-agent too", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("user", userId, { baseTier: "pro" }));

        const lead = await create();
        const nested = lead.run.childThreadId as string;
        const worker = await create({ name: "Only", parentThreadId: nested, toolCallId: "n-0" });
        let latest: string = worker.run._id;

        for (let index = 0; index < 6; index += 1) {
            await claim(latest);
            await finish(latest);

            const again = (await dispatch({ childThreadId: worker.run.childThreadId, parentThreadId: nested, toolCallId: `n-msg-${String(index)}` })) as {
                run: { _id: string };
            };

            latest = again.run._id;
        }

        await claim(latest);
        await finish(latest);

        // Seven runs, one child: the lifetime cap of five is not reached.
        const oneShot = await harness.run(
            async (ctx: any) => await admitSubAgentRun(ctx, { parentThreadId: nested, task: "Side question", toolCallId: "one-shot", userId }),
        );

        expect(oneShot).not.toHaveProperty("error");
    });

    it("refuses a second distinct worker beyond the lifetime cap at depth 2", async () => {
        const first = await create();
        const nested = first.run.childThreadId as string;

        for (let index = 0; index < 5; index += 1) {
            const worker = await create({ name: `N${String(index)}`, parentThreadId: nested, toolCallId: `n-${String(index)}` });

            await claim(worker.run._id);
            await finish(worker.run._id);
        }

        expect(await dispatch({ name: "Sixth", parentThreadId: nested, toolCallId: "n-6" })).toMatchObject({
            error: expect.stringMatching(LIFETIME_CAP),
        });
    });
});

describe("a worker run's claim", () => {
    it("charges the daily quotas once as it leaves queued; a redelivered claim charges nothing", async () => {
        const { run } = await create();

        const beforeKeys = await rateLimitKeys();

        expect(beforeKeys.filter((key) => key.includes("chat/dailyText"))).toHaveLength(0);
        expect(await claim(run._id)).toMatchObject({ _id: run._id });

        const afterKeys = await rateLimitKeys();

        expect(afterKeys.some((key) => key.includes("chat/dailyText:free"))).toBe(true);

        const spent = await harness.run(async (ctx: any) => await ctx.db.query("rateLimits").collect());

        expect(await claim(run._id)).toBeNull();
        expect(await harness.run(async (ctx: any) => await ctx.db.query("rateLimits").collect())).toStrictEqual(spent);
    });

    it("marks the worker's thread running, and active again when the run ends", async () => {
        const { run } = await create();
        const statusOf = async () => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", run.childThreadId))) as { status: string }).status;

        await claim(run._id);
        expect(await statusOf()).toBe("running");
        await finish(run._id);
        expect(await statusOf()).toBe("active");
    });

    it("ends the run as failed, charging nothing more, when the daily limit is spent", async () => {
        const { run } = await create();

        // The free tier's daily text allowance, spent.
        await harness.run(async (ctx: any) => {
            const { createRatelimit } = await import("../lib/rate-limiter");
            const limiter = createRatelimit("chat/dailyText:free", ctx.db as never);

            for (let index = 0; index < 1000; index += 1) {
                const { ok } = await limiter.limit(userId);

                if (!ok) {
                    break;
                }
            }
        });

        expect(await claim(run._id)).toBeNull();

        const [failed] = await runs();

        expect(failed).toMatchObject({ error: expect.stringMatching(DAILY_LIMIT), status: "failed" });
    });
});

describe("archiving a worker", () => {
    const archive = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { status: "archived" }));
    const statusOf = async (threadId: string) => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { status: string }).status;

    it("stays archived after the running run ends, and the next dispatch is refused", async () => {
        const { run } = await create();

        await claim(run._id);
        await archive(run.childThreadId!);
        await finish(run._id);

        expect(await statusOf(run.childThreadId!)).toBe("archived");
        expect(await dispatch({ childThreadId: run.childThreadId, toolCallId: "call-2" })).toMatchObject({ kind: "archived" });
    });

    it("cancels a queued run at the claim without charging it", async () => {
        const { run } = await create();

        await archive(run.childThreadId!);

        expect(await claim(run._id)).toBeNull();

        const [cancelled] = await runs();
        const keys = await rateLimitKeys();

        expect(cancelled).toMatchObject({ status: "cancelled" });
        expect(keys.filter((key) => key.includes("chat/dailyText"))).toHaveLength(0);
        expect(await statusOf(run.childThreadId!)).toBe("archived");
    });
});

describe("a Stop in the lead", () => {
    it("ends the lead's dispatches but not a message a person typed into a worker's thread", async () => {
        const dispatched = await create({ name: "A", toolCallId: "call-a" });
        const other = await create({ name: "B", toolCallId: "call-b" });

        await claim(other.run._id);
        await finish(other.run._id);

        // A person types into B; the lead's own dispatch to A is still queued.
        const typed = (await dispatch({ childThreadId: other.run.childThreadId, clientId: "typed-1" })) as { run: { _id: string } };

        await claim(typed.run._id);
        await harness.run(async (ctx: any) => await cancelSubAgentRunsForStop(ctx, leadId, userId));

        const all = await runs();

        expect(all.find((run) => run._id === typed.run._id)).toMatchObject({ status: "running" });
        expect(all.find((run) => run._id === dispatched.run._id)).toMatchObject({ status: "cancelled" });
    });
});

describe("a loop unwinding after a Stop", () => {
    it("keeps the next message queued behind it however many newer runs were cancelled while queued", async () => {
        const first = await create();

        await claim(first.run._id);
        await harness.run(async (ctx: any) => await cancelSubAgentRunsForStop(ctx, first.run.childThreadId!, userId));

        const [live] = await runs();

        // Runs cancelled before they started carry no `startedAt`; enough of them bury the unwinding loop from a fixed-size read.
        await harness.run(async (ctx: any) => {
            for (let index = 1; index <= 25; index += 1) {
                const { _creationTime, _id, ...fields } = live;

                await ctx.db.insert("subAgentRuns", {
                    ...fields,
                    clientId: `buried-${String(index)}`,
                    createdAt: live.createdAt + index,
                    // `insert` drops undefined keys: these runs never started.
                    loopExitedAt: undefined,
                    startedAt: undefined,
                    status: "cancelled",
                    toolCallId: `buried-${String(index)}`,
                });
            }
        });

        const next = (await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-after" })) as { run: { _id: string } };

        const started = await claim(next.run._id);

        expect(started).toBeNull();
    });
});

describe("a Stop in a worker's thread", () => {
    it("cancels its active run, not an older finished one", async () => {
        const first = await create();

        await claim(first.run._id);
        await finish(first.run._id);

        const second = (await dispatch({ childThreadId: first.run.childThreadId, toolCallId: "call-2" })) as { run: { _id: string } };

        await claim(second.run._id);

        const cancelled = await harness.run(async (ctx: any) => await cancelSubAgentRunsForStop(ctx, first.run.childThreadId!, userId));

        expect(cancelled).toBe(1);
        const all = await runs();

        expect(all.find((run) => run._id === second.run._id)).toMatchObject({ status: "cancelled" });
    });
});

describe("the dispatch policy", () => {
    const setPolicy = async (policy: Record<string, unknown> | undefined) =>
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", leadId, { workerPolicy: policy }));

    it("refuses a source the lead does not allow at admission, before any limit or charge, and lets an allowed one through afterwards", async () => {
        const keysBefore = await rateLimitKeys();
        const refused = await dispatch({ dispatchedBy: "trigger", name: "Researcher", toolCallId: "call-create" });

        expect(refused).toMatchObject({ kind: "forbidden" });
        expect(await runs()).toHaveLength(0);
        // Not even the `subAgents/run` limit was touched, and the claim was given back.
        expect(await rateLimitKeys()).toStrictEqual(keysBefore);

        expect(await dispatch({ dispatchedBy: "lead", name: "Researcher", toolCallId: "call-create" })).toMatchObject({ created: true });
    });

    it("allows an unattended source once the lead's policy lists it, and records who sent every run", async () => {
        await setPolicy({ allowedSources: ["lead", "trigger"], hostDispatch: "ask" });

        const first = await create({ dispatchedBy: "trigger" });

        expect(first.run).toMatchObject({ dispatchedBy: "trigger" });

        await claim(first.run._id);
        await finish(first.run._id);

        // A message the lead sends carries its own source, and a refused one beside it leaves nothing behind.
        const second = await dispatch({ childThreadId: first.run.childThreadId, dispatchedBy: "lead", toolCallId: "call-2" });

        expect(second).toMatchObject({ created: true, run: { dispatchedBy: "lead" } });
        expect(await dispatch({ childThreadId: first.run.childThreadId, dispatchedBy: "messenger", toolCallId: "call-3" })).toMatchObject({
            kind: "forbidden",
        });
        expect(await runs()).toHaveLength(2);
    });

    it("refuses an outside agent by default, and a person typing by an explicit policy that leaves them out", async () => {
        expect(await dispatch({ dispatchedBy: "outside_agent", name: "W", toolCallId: "call-a" })).toMatchObject({ kind: "forbidden" });

        await setPolicy({ allowedSources: ["lead"], hostDispatch: "ask" });
        expect(await dispatch({ clientId: "client-1", dispatchedBy: "user", name: "W" })).toMatchObject({ kind: "forbidden" });
    });

    it("names the source in the result posted to the lead", async () => {
        await setPolicy({ allowedSources: ["lead", "messenger"], hostDispatch: "ask" });

        const { run } = await create({ dispatchedBy: "messenger" });

        await claim(run._id);
        await finish(run._id);

        const posted = await messagesIn(leadId);

        expect(JSON.stringify(posted.map((row: any) => row.message.content))).toContain("Sent by: a messenger reply");
    });

    it("enforces the hourly limit the policy sets, counting only that lead's worker runs", async () => {
        await setPolicy({ allowedSources: ["lead", "user"], hostDispatch: "ask", maxDispatchesPerHour: 2 });

        await create({ name: "A", toolCallId: "call-a" });
        await create({ name: "B", toolCallId: "call-b" });

        expect(await dispatch({ name: "C", toolCallId: "call-c" })).toMatchObject({ kind: "limit" });
    });
});

describe("a paused lead", () => {
    const holdLead = async (owner = userId) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: "prompt",
                    pauseHeld: true,
                    status: "pending",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: leadId,
                    userId: owner,
                }),
        );
    const endHold = async (streamId: unknown, end: typeof cancelHeldRuns) =>
        await harness.run(async (ctx: any) => {
            const stream = await ctx.db.get("persistentStreams", streamId);

            await ctx.db.patch("persistentStreams", streamId, { pauseHeld: null, status: "done" });
            await end(ctx, stream);
        });

    it("holds a queued worker run, uncharged, until the pause ends", async () => {
        const streamId = await holdLead();
        const { run } = await create();

        expect(await claim(run._id)).toBeNull();
        await expect(runs()).resolves.toMatchObject([{ status: "queued" }]);

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, { pauseHeld: null }));

        expect(await claim(run._id)).not.toBeNull();
    });

    it("cancels a queued run uncharged when the pause expired, without starting it", async () => {
        const streamId = await holdLead();
        const { run } = await create();

        await endHold(streamId, cancelHeldRuns);

        await expect(runs()).resolves.toMatchObject([{ _id: run._id, status: "cancelled" }]);
        await expect(rateLimitKeys()).resolves.not.toContainEqual(expect.stringContaining("tasks/dailyRuns"));
    });

    it("never holds or cancels the owner's work for a collaborator's pause", async () => {
        const streamId = await holdLead(await insertUser());
        const { run } = await create();

        await endHold(streamId, cancelHeldRuns);
        await holdLead(await insertUser());

        await expect(runs()).resolves.toMatchObject([{ status: "queued" }]);
        expect(await claim(run._id)).not.toBeNull();
    });

    it("leaves an earlier reply's run and the owner's own message to a worker alone", async () => {
        const earlier = await create();

        // Sent well before the reply that gets paused.
        await harness.run(async (ctx: any) => await ctx.db.patch("subAgentRuns", earlier.run._id, { createdAt: Date.now() - 60_000 }));

        const streamId = await holdLead();
        const direct = await create({ dispatchedBy: "user", toolCallId: "call-direct" });

        await endHold(streamId, cancelHeldRuns);

        await expect(runs()).resolves.toMatchObject([{ status: "queued" }, { status: "queued" }]);
        await holdLead();
        expect(await claim(earlier.run._id)).not.toBeNull();
        expect(await claim(direct.run._id)).not.toBeNull();
    });
});
