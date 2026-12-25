/**
 * "Check first" for a recurring task, from the sweep to the write that marks the task done, against the in-memory database: what a slot
 * with nothing new leaves behind, who may start a run, when the cursor moves and what a round is told. The outside world (a page, a chat's
 * scan, the model) is faked; the rules of a look itself are tested with the routines' check (`triggers/precheck.test.ts`).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { sourceKey } from "../lib/check-first";
import schema from "../schema";
import { EventCheckError } from "../triggers/event-sources/check-failure";
import { MAX_ACTIVE_EVENT_WATCHERS } from "../triggers/event-sources/types";
import type { PrecheckSource } from "../triggers/validators";

const registry = vi.hoisted(() => new Map<string, unknown>());
const world = vi.hoisted(() => {
    return {
        judge: vi.fn(async (): Promise<unknown> => {
            return { reason: "", work: true };
        }),
        /** What the page answers; an `Error` is thrown. */
        page: "" as Error | string,
        /** The newest settled reply of the watched chat, or an `Error`. */
        reply: undefined as Error | string | undefined,
    };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../triggers/events", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../triggers/events")>()),
        eventCheckContextFor: (_ctx: unknown, _userId: string, now: number) => {
            return {
                fetchPage: async () => {
                    if (world.page instanceof Error) {
                        throw world.page;
                    }

                    return { text: `<p>${world.page}</p>`, truncated: false };
                },
                now,
                scanThread: async (_threadId: string, after: { order: number } | undefined) => {
                    if (world.reply instanceof Error) {
                        throw world.reply;
                    }

                    return after && world.reply !== undefined
                        ? { baseline: { order: 9, stepOrder: 0 }, reply: { id: "m9", text: world.reply } }
                        : { baseline: { order: 1, stepOrder: 0 } };
                },
            };
        },
    };
});

vi.mock("../lib/check-first", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/check-first")>()), makeModelJudge: () => world.judge };
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const { cancelTask, createTask, reviewTask, updateTask } = await import("./functions");
const { checkDueTasks, claimRound, completeRound } = await import("./internal");
const { dropGivenSources, finishTaskLook, givenInput, lapseTaskLook, loadTaskLook, lookTaskSlot } = await import("./precheck");

const USER = "user-a";
const NOW = Date.UTC(2026, 10, 6, 12, 30);
const HOUR = 60 * 60_000;
const PAGE: PrecheckSource = { kind: "page", url: "https://example.com/prices" };
const CHAT: PrecheckSource = { kind: "thread", threadId: "chat-1" };
const PASS = { pass: true, reasons: ["ok"] };
const FAIL = { pass: false, reasons: ["incomplete"] };

let harness: ReturnType<typeof lunoraTest>;

const run = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));
const as = () => harness.withIdentity({ apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId: USER } as never);
const readTask = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("tasks", id));
const fieldOf = async (id: string, field: string): Promise<any> => {
    const task = await readTask(id);

    return task[field];
};
const patchTask = async (id: string, fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch("tasks", id, fields));
};
const rowsOf = async (table: string): Promise<any[]> => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());

const insertTask = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("tasks", {
                attemptCount: 0,
                checksFirst: true,
                createdAt: 1,
                cronExpression: "0 * * * *",
                dependsOn: [],
                instructions: "Report price changes",
                maxRepairRounds: 1,
                nextRunAt: NOW - HOUR / 2,
                precheck: { sources: [PAGE] },
                recurring: true,
                status: "done",
                title: "Prices",
                updatedAt: 5,
                userId: USER,
                ...overrides,
            }),
    );

const lookJobs = (): { taskId: string; token: string }[] =>
    jobsQueueMessages.flatMap((message) => {
        const args = message.body.args as { args?: { taskId: string; token: string }; target?: string };

        return args.target?.includes("lookTaskSlot") && args.args ? [args.args] : [];
    });
const roundJobs = (): Record<string, unknown>[] =>
    jobsQueueMessages.filter((message) => message.body.functionPath.includes("runTaskRound")).map((message) => message.body.args ?? {});

/** Runs the look the sweep queued last, as the jobs queue does. */
const look = async (job = lookJobs().at(-1)): Promise<void> => {
    await harness.run(
        async (ctx: any) =>
            await (lookTaskSlot as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(
                { runMutation: ctx.runMutation, runQuery: ctx.runQuery },
                job,
            ),
    );
};
const sweep = async (): Promise<void> => {
    await run(checkDueTasks, {});
};
/** One slot: the sweep, then its look. The task is due again whatever the last slot did. */
const slot = async (taskId: string): Promise<void> => {
    await patchTask(taskId, { nextRunAt: NOW - HOUR / 2 });
    await sweep();
    await look();
};
const claimNext = async (taskId: string): Promise<any> => {
    const { cycle, round } = roundJobs().at(-1)!;

    return await run(claimRound, { cycle, origin: "schedule", round, taskId });
};
const finish = async (runId: string, verdict = PASS, threadId?: string): Promise<void> => {
    await run(completeRound, { outcome: { finalAnswer: "answer", kind: "verified", verdict }, runId, ...(threadId !== undefined && { threadId }) });
};
/** The first look has no baseline and runs; its completed run sets one. */
const withBaseline = async (overrides: Record<string, unknown> = {}): Promise<string> => {
    const taskId = await insertTask(overrides);

    await slot(taskId);

    const claimed = await claimNext(taskId);

    await finish(claimed.runId);
    jobsQueueMessages.length = 0;

    return taskId;
};

beforeAll(async () => {
    // The queued targets keep their names: a job is found, and run, by them.
    registerModule(registry, "tasks_precheck", { dropGivenSources, finishTaskLook, loadTaskLook });
    registerModule(registry, "tasks_internal", await import("./internal"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
});

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    jobsQueueMessages.length = 0;
    world.page = "10 EUR";
    world.reply = undefined;
    world.judge.mockClear();
    world.judge.mockResolvedValue({ reason: "", work: true });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("a slot with nothing new", () => {
    it("starts nothing and is recorded on the task, whose state and sign of life stay as they were", async () => {
        const taskId = await withBaseline();
        const before = await readTask(taskId);

        await slot(taskId);

        const after = await readTask(taskId);

        expect(after).toMatchObject({ attemptCount: 1, lastSkippedAt: Date.UTC(2026, 10, 6, 12), lastSkipReason: "nothing_new", status: "done" });
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(after.precheckLookedAt).toBe(NOW);
        expect(after.precheckLook).toBeUndefined();
        expect(after.nextRunAt).toBeGreaterThan(NOW);
        expect(roundJobs()).toHaveLength(0);
        // The one run and the one notice are the baseline's.
        expect(await rowsOf("taskRuns")).toHaveLength(1);
        expect(await rowsOf("notifications")).toHaveLength(1);
    });

    it("says what the model found, and does not ask it about the same page again", async () => {
        const taskId = await withBaseline({ precheck: { model: true, sources: [PAGE] } });

        world.page = "10 EUR, new footer";
        world.judge.mockResolvedValue({ reason: "Only the footer differs.", work: false });
        await slot(taskId);

        expect(await readTask(taskId)).toMatchObject({ lastSkipNote: "Only the footer differs.", lastSkipReason: "nothing_to_do" });

        await slot(taskId);

        const again = await readTask(taskId);

        expect(again.lastSkipReason).toBe("nothing_new");
        expect(again.lastSkipNote).toBeUndefined();
        expect(world.judge).toHaveBeenCalledTimes(1);
    });
});

describe("the cursor", () => {
    it("stays when the run that was given the change fails, and moves with the run that completes", async () => {
        const taskId = await withBaseline();

        world.page = "12 EUR";
        await slot(taskId);

        const failed = await claimNext(taskId);

        expect(failed.given.parts[0].text).toContain("<event-data>\n12 EUR\n</event-data>");
        await run(completeRound, { outcome: { error: "boom", kind: "error" }, runId: failed.runId });
        expect(await fieldOf(taskId, "precheckGiven")).toBeUndefined();

        await slot(taskId);

        const completed = await claimNext(taskId);

        expect(completed.given.parts[0].text).toContain("12 EUR");
        await finish(completed.runId);
        await slot(taskId);

        expect(await readTask(taskId)).toMatchObject({ lastSkipReason: "nothing_new", status: "done" });
    });

    it("waits for the review, and every round and the retry are given the same change without another look", async () => {
        const taskId = await withBaseline();

        world.page = "12 EUR";
        await slot(taskId);

        const first = await claimNext(taskId);

        await finish(first.runId, FAIL);

        const repair = await claimNext(taskId);

        expect(repair.given).toStrictEqual(first.given);
        await finish(repair.runId, FAIL);
        expect(await readTask(taskId)).toMatchObject({ precheckGiven: { parts: first.given.parts }, status: "needs_review" });

        await as().mutation(reviewTask as never, { decision: "retry", taskId } as never);

        const retried = await claimNext(taskId);

        expect(retried.given).toStrictEqual(first.given);
        expect(lookJobs()).toHaveLength(1);
        await finish(retried.runId);

        const done = await readTask(taskId);

        expect(done.precheckGiven).toBeUndefined();
        expect(done.precheckState.rev).toBe(2);
    });

    it("marks the kept chat a run writes the change into, from the claim on, until the task goes on elsewhere", async () => {
        const taskId = await withBaseline();

        await patchTask(taskId, { runDestination: "continue_thread" });
        world.page = "12 EUR";
        await slot(taskId);

        const first = await claimNext(taskId);
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "completed", title: "Prices", userId: USER }));

        await finish(first.runId, PASS, threadId);
        expect(await readTask(taskId)).toMatchObject({ lastRunThreadId: threadId, precheckThreadId: threadId });

        // Without a change of its own: the chat still quotes the page.
        await patchTask(taskId, { activeCycle: "by-hand", status: "queued" });

        const later: any = await run(claimRound, { cycle: "by-hand", origin: "manual", round: 0, taskId });

        expect(await fieldOf(taskId, "precheckThreadId")).toBe(threadId);
        await finish(later.runId, PASS, "another-chat");
        expect(await fieldOf(taskId, "precheckThreadId")).toBeUndefined();
    });

    it.each([
        ["cancelled", async (taskId: string) => await as().mutation(cancelTask as never, { taskId } as never)],
        [
            "rejected",
            async (taskId: string) => {
                await patchTask(taskId, { status: "needs_review" });
                await as().mutation(reviewTask as never, { decision: "reject", taskId } as never);
            },
        ],
    ])("stays when the run is %s", async (_name, end) => {
        const taskId = await withBaseline();
        const { precheckState } = await readTask(taskId);

        world.page = "12 EUR";
        await slot(taskId);
        await claimNext(taskId);
        await end(taskId);

        const ended = await readTask(taskId);

        expect(ended.precheckGiven).toBeUndefined();
        expect(ended.precheckState).toStrictEqual(precheckState);
    });
});

describe("a look that is overtaken", () => {
    it("starts one run however many looks report for the slot", async () => {
        const taskId = await insertTask();

        await sweep();
        await look();
        await look();

        expect(roundJobs()).toHaveLength(1);
        expect(await fieldOf(taskId, "status")).toBe("queued");
    });

    it("does not start a second look while one is under way, and replaces one that never reported", async () => {
        const taskId = await insertTask();

        await sweep();
        await patchTask(taskId, { nextRunAt: NOW - 1 });
        await sweep();

        expect(lookJobs()).toHaveLength(1);
        expect(await fieldOf(taskId, "lastSkipReason")).toBe("still_running");

        vi.setSystemTime(NOW + HOUR);
        await patchTask(taskId, { nextRunAt: NOW });
        await sweep();
        expect(lookJobs()).toHaveLength(2);

        // The first one reports after all: it is no longer the task's.
        await look(lookJobs()[0]);
        expect(roundJobs()).toHaveLength(0);
    });

    it("ends the slot of a look whose job died, with the cursors and the status as they were", async () => {
        const taskId = await withBaseline();

        world.page = "12 EUR";
        await sweep();
        await patchTask(taskId, { nextRunAt: NOW - 1 });
        await sweep();
        await run(lapseTaskLook, lookJobs()[0]!);

        expect(await readTask(taskId)).toMatchObject({ lastSkipReason: "check_failed", precheckState: { rev: 1 }, status: "done" });

        await slot(taskId);
        expect(roundJobs()).toHaveLength(1);
    });

    it.each([
        [
            "check_edited",
            async (taskId: string) =>
                await as().mutation(
                    updateTask as never,
                    { cronExpression: "0 * * * *", dependsOn: [], instructions: "Other", taskId, title: "Prices" } as never,
                ),
        ],
        ["still_running", async (taskId: string) => await patchTask(taskId, { activeCycle: "by-hand", status: "running" })],
        ["paused", async () => await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: 1, userId: USER }))],
    ])("skips as %s when that happened during the look", async (reason, meanwhile) => {
        const taskId = await insertTask();

        await sweep();
        await meanwhile(taskId);
        // Read the task as it was, and report after: the edit's own revision is what refuses the report.
        const { token } = lookJobs()[0]!;

        await run(finishTaskLook, { at: NOW, expectedRev: 0, outcome: { given: { cursors: [], parts: [], unreadable: false }, kind: "run" }, taskId, token });

        const task = await readTask(taskId);

        expect(task.lastSkipReason).toBe(reason);
        expect(task.precheckGiven).toBeUndefined();
        expect(roundJobs()).toHaveLength(0);
    });

    it("changes nothing when the task is deleted meanwhile", async () => {
        const taskId = await insertTask();

        await sweep();
        await harness.run(async (ctx: any) => await ctx.db.delete("tasks", taskId));
        await look();

        expect(roundJobs()).toHaveLength(0);
    });

    it("does not look for a task that waits for its dependencies", async () => {
        const other = await insertTask({
            checksFirst: undefined,
            cronExpression: undefined,
            nextRunAt: undefined,
            precheck: undefined,
            recurring: false,
            status: "todo",
        });
        const taskId = await insertTask({ dependsOn: [other] });

        await sweep();

        expect(lookJobs()).toHaveLength(0);
        expect(await readTask(taskId)).toMatchObject({ lastSkipReason: "blocked", status: "blocked" });
    });
});

describe("a source that cannot be read", () => {
    it("is never nothing new: the task runs and is told, and the owner hears of it once", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        const taskId = await withBaseline();
        const { precheckState } = await readTask(taskId);

        world.page = new EventCheckError("gone");

        for (const round of [1, 2, 3, 4]) {
            vi.setSystemTime(NOW + round);
            await slot(taskId);

            const claimed = await claimNext(taskId);

            expect(claimed.given).toStrictEqual({ parts: [], unreadable: true });
            await finish(claimed.runId);
        }

        const task = await readTask(taskId);

        expect(task.precheckState).toStrictEqual(precheckState);
        expect(task.lastError).toBeUndefined();

        const notices = await rowsOf("notifications");

        expect(notices.filter((row) => row.outcome === "failure")).toHaveLength(1);
    });
});

describe("saving the check", () => {
    const definition = (fields: Record<string, unknown> = {}) => {
        return { cronExpression: "0 * * * *", dependsOn: [], instructions: "Report price changes", title: "Prices", ...fields };
    };
    const create = async (fields: Record<string, unknown> = {}): Promise<string> => {
        const { taskId } = (await as().mutation(createTask as never, definition({ precheck: { sources: [PAGE] }, ...fields }) as never)) as { taskId: string };

        return taskId;
    };
    const edit = async (taskId: string, fields: Record<string, unknown>): Promise<any> => {
        await as().mutation(updateTask as never, { ...definition(fields), taskId } as never);

        return await readTask(taskId);
    };

    it.each([
        ["a task that does not repeat", { cronExpression: undefined }, "Only a task that repeats"],
        ["a coding agent, which has a shell", { codingAgent: { agent: "codex", repoUrl: "https://github.com/a/b" } }, "must never drive a shell"],
        ["a chat the person may not read", { precheck: { sources: [CHAT] } }, "Thread not found"],
    ])("is refused for %s", async (_name, fields, message) => {
        await expect(create(fields)).rejects.toThrow(message);
    });

    it("is refused for the chat the task's own runs are added to", async () => {
        const chatId = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "Kept", updatedAt: 1, userId: USER }),
        );
        const taskId = await insertTask({ lastRunThreadId: chatId });

        await expect(edit(taskId, { precheck: { sources: [{ kind: "thread", threadId: chatId }] }, runDestination: "continue_thread" })).rejects.toThrow(
            "its own runs are added to",
        );
    });

    it("shares its cap with the event triggers and routines that look at sources", async () => {
        for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS - 1; count += 1) {
            await insertTask();
        }

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggers", { createdAt: 1, enabled: true, model: "m", name: "Watch", type: "event", updatedAt: 1, userId: USER }),
        );

        await expect(create()).rejects.toThrow("switched on at a time");
    });

    it("is kept by an edit that does not name it, and goes with the schedule or on `null`", async () => {
        const taskId = await withBaseline();
        const renamed = await edit(taskId, { title: "Renamed" });

        // Another purpose: what the model found is judged afresh, where the page was read stays.
        expect(renamed).toMatchObject({ checksFirst: true, precheck: { sources: [PAGE] }, precheckState: { cursors: [{ key: sourceKey(PAGE) }], rev: 2 } });

        const cleared = await edit(taskId, { precheck: null, title: "Renamed" });

        expect([cleared.precheck, cleared.checksFirst, cleared.precheckLookedAt]).toStrictEqual([undefined, undefined, undefined]);
        expect(cleared.precheckState).toStrictEqual({ cursors: [], rev: 3 });

        await edit(taskId, { precheck: { sources: [PAGE] }, title: "Renamed" });

        const once = await edit(taskId, { cronExpression: undefined, title: "Renamed" });

        expect(once.precheck).toBeUndefined();
    });
});

describe("a watched chat's reply", () => {
    const atReply = { precheckState: { cursors: [{ at: 1, key: sourceKey(CHAT), lastOrder: 1, lastStepOrder: 0 }], rev: 1 } };

    it("is left out, and its cursor with it, when the chat can no longer be read as the round starts", async () => {
        const taskId = await insertTask({ precheck: { sources: [CHAT] }, ...atReply });

        world.reply = "The deal is off";
        await slot(taskId);

        const claimed = await claimNext(taskId);
        const { activeCycle } = await readTask(taskId);

        expect(claimed.given.parts[0]).toMatchObject({ threadId: "chat-1" });
        world.reply = new EventCheckError("locked");

        const told = await harness.run(
            async (ctx: any) =>
                await givenInput({ runMutation: ctx.runMutation } as never, claimed.given, { cycle: activeCycle, taskId: taskId as never, userId: USER }),
        );

        expect(told).not.toContain("The deal is off");
        expect(await fieldOf(taskId, "precheckGiven")).toMatchObject({ cursors: [], parts: [], unreadable: true });

        await finish(claimed.runId);
        expect(await fieldOf(taskId, "precheckState")).toStrictEqual(atReply.precheckState);
    });

    it("never goes into a kept chat that other people can open", async () => {
        const keptId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threads", { createdAt: 1, orgSharedWith: "org-1", status: "active", title: "Kept", updatedAt: 1, userId: USER }),
        );
        const taskId = await insertTask({ lastRunThreadId: keptId, precheck: { sources: [CHAT] }, runDestination: "continue_thread", ...atReply });

        world.reply = "The deal is off";
        await slot(taskId);

        const claimed = await claimNext(taskId);

        expect(claimed.continueThreadId).toBeUndefined();
        expect(await fieldOf(taskId, "lastRunNotice")).toMatchObject({ reason: "thread_shared" });
    });
});
