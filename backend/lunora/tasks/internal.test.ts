/**
 * The runner's state machine against a real (in-memory) database: claims are
 * idempotent, the repair loop stops at its cap, completion unblocks dependents,
 * a cancelled cycle's late result is discarded, and the minute tick re-queues
 * due recurrences — fairly across users — and fails stale rounds. A claim is
 * refused for an account being deleted, an anonymous account, a model no longer
 * allowed and a spent daily limit.
 *
 * Scheduled jobs are only inspected, never run — `runTaskRound` would call a model.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { patchById } from "../lib/patch";
import schema from "../schema";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { ANONYMOUS_TASKS_MESSAGE, DAILY_LIMIT_MESSAGE, DAILY_LIMIT_SCHEDULE_MESSAGE } from "./account";
import {
    checkDueTasks,
    claimRound,
    completeRound,
    getTaskToolProject,
    recordRunNotice,
    recordRunThread,
    releaseHeldTasks,
    runProjectFor,
    runThreadProblem,
} from "./internal";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { CLOSED_WHEN_DUE_MESSAGE, CODING_AGENT_CAPPED_MESSAGE } from "./claim";
import { MAX_RECURRENCES_PER_USER_PER_SWEEP } from "./logic";

// `user` is a `.global()` (D1) table the in-memory harness cannot write, so the
// account behind each claim is looked up here instead.
const { members, users } = vi.hoisted(() => {
    return { members: new Set<string>(), users: new Map<string, { isAnonymous?: boolean; role?: string }>() };
});

// `projects` is a `.global()` table too: which projects the owner may file into, and their context, is set here.
const { readableProjects } = vi.hoisted(() => {
    return { readableProjects: new Map<string, { context?: string }>() };
});

vi.mock("../projects/functions", async (importOriginal) => {
    const found = async (_ctx: unknown, projectId: string) => {
        const project = readableProjects.get(projectId);

        return project ? { _id: projectId, ...project } : null;
    };

    const { projectRunContext } = await importOriginal<typeof import("../projects/functions")>();

    return { projectRunContext, readableProject: found, writableProject: found };
});

// A test sets `failing` to make the stuck-task notice write throw, as an inbox write or a schedule can.
const { noticeWrites } = vi.hoisted(() => {
    return { noticeWrites: { failing: false } };
});

// The announcement itself is `notifications/messenger-delivery.test.ts`; here only whether a finished round asks for one.
const { announcements } = vi.hoisted(() => {
    return { announcements: [] as Record<string, unknown>[] };
});

vi.mock("../notifications/messenger-delivery", () => {
    return {
        queueMessengerDelivery: async (_ctx: unknown, run: Record<string, unknown>) => {
            announcements.push(run);
        },
    };
});

vi.mock("../notifications/notify", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../notifications/notify")>();

    return {
        ...actual,
        notify: async (ctx: unknown, input: Parameters<typeof actual.notify>[1]) => {
            if (noticeWrites.failing && input.type === "task_stuck") {
                throw new Error("inbox unavailable");
            }

            return await actual.notify(ctx as never, input);
        },
    };
});

/** Owners whose account is suspended. */
const { suspended } = vi.hoisted(() => {
    return { suspended: new Set<string>() };
});

vi.mock("../organization-security/access-rows", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../organization-security/access-rows")>()),
        isAccountClosed: async (_ctx: unknown, userId: string) => suspended.has(userId),
    };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        // `member` is a `.global()` table too: membership is `organizationId:userId` in `members`.
        getMemberByOrganizationAndUser: async (_ctx: unknown, organizationId: string, userId: string) =>
            members.has(`${organizationId}:${userId}`) ? { organizationId, userId } : null,
        getUser: async (_ctx: unknown, userId: string) => {
            const user = users.get(userId);

            return user ? { _id: userId, ...user } : null;
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

const USER = "user-a";
const UNVERIFIED_RE = /verification could not run/u;
const TASK_UNREADABLE_RE = /could not be read/u;
const PAUSED_RE = /^Paused after 3 failed runs in a row/u;
const MODEL_GONE_RE = /no longer available/u;
const FAIL = { pass: false, reasons: ["Missing the summary"], repairInstructions: "Add a summary" };
const PASS = { pass: true, reasons: ["All criteria met"] };

let harness: Harness;

const insertTask = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("tasks", {
                attemptCount: 0,
                createdAt: 1,
                dependsOn: [],
                instructions: "Summarise the report",
                maxRepairRounds: 2,
                recurring: false,
                status: "todo",
                title: "Summary",
                updatedAt: 1,
                userId: USER,
                ...overrides,
            }),
    );

const getTask = async (id: string): Promise<any> =>
    await harness.run(async (ctx: any) => (await ctx.db.get("tasks", id as never)) ?? (await ctx.db.get("taskRuns", id as never)));

/** The owner's inbox (`notifications/notify.ts`), as type/outcome/title. */
const inbox = async (): Promise<{ outcome?: string; title: string; type: string }[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("notifications").collect();

        return rows
            .filter((row: any) => row.userId === USER)
            .map(({ outcome, title, type }: any) => {
                return { outcome, title, type };
            });
    });

/** What the owner's inbox rows say. */
const noticeBodies = async (): Promise<(string | undefined)[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("notifications").collect();

        return rows.map(({ body }: any) => body);
    });

const statusOf = async (id: string): Promise<string> => await getTask(id).then((row) => row.status);

/** Rounds go on the jobs queue, not the scheduler (`lib/job-queue.ts`); the test stub records them. */
const roundJobs = (): { args: Record<string, unknown> }[] =>
    jobsQueueMessages
        .filter((message) => message.body.functionPath.includes("runTaskRound"))
        .map((message) => {
            return { args: message.body.args ?? {} };
        });

/** Internal procedures are unreachable from the harness's RPC boundary; call them the way the runner does. */
const runInternal = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));

const claim = async (taskId: string, round: number, cycle = "c1"): Promise<any> => await runInternal(claimRound, { cycle, origin: "manual", round, taskId });

const complete = async (args: Record<string, unknown>): Promise<unknown> => await runInternal(completeRound, args);

const verified = (runId: string, finalAnswer: string, verdict: typeof FAIL | typeof PASS, threadId?: string): Promise<unknown> =>
    complete({ outcome: { finalAnswer, kind: "verified", verdict }, runId, ...(threadId && { threadId }) });

beforeEach(() => {
    announcements.length = 0;
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
    users.clear();
    users.set(USER, {});
    readableProjects.clear();
    members.clear();
    suspended.clear();
});

afterEach(() => {
    harness.close();
});

describe("claimRound", () => {
    it("claims a queued round once and refuses a duplicate or a stale cycle", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });

        const first = await claim(taskId, 0);

        expect(first).toMatchObject({ instructions: "Summarise the report", title: "Summary", userId: USER });
        expect(await claim(taskId, 0)).toBeNull();
        expect(await claim(taskId, 0, "other-cycle")).toBeNull();

        const task = await getTask(taskId);

        expect(task.status).toBe("running");
        expect(task.attemptCount).toBe(1);
    });

    it.each([true, false, undefined])("hands the round who made the task (byKey %s), and says nothing where that was not kept", async (byKey) => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued", ...(byKey !== undefined && { byKey }) });
        const claimed = await claim(taskId, 0);

        expect(claimed.byKey).toBe(byKey);
    });

    it("refuses a task that is not queued", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "todo" });

        expect(await claim(taskId, 0)).toBeNull();
    });
});

describe("repair loop", () => {
    it("repairs with the verifier's feedback up to the cap, then asks for review", async () => {
        const taskId = await insertTask({ activeCycle: "c1", maxRepairRounds: 2, status: "queued" });

        for (const round of [0, 1]) {
            const claimed = await claim(taskId, round);

            if (round > 0) {
                // A new thread per round has no history: the round is given the attempt it repairs.
                expect(claimed.repair).toStrictEqual({ previousAnswer: "draft", reasons: FAIL.reasons, repairInstructions: FAIL.repairInstructions });
            }

            expect(await verified(claimed.runId, "draft", FAIL, `t${String(round)}`)).toBe("repair");
            expect(roundJobs().at(-1)?.args).toMatchObject({ cycle: "c1", origin: "repair", round: round + 1, taskId });
        }

        const last = await claim(taskId, 2);

        expect(await verified(last.runId, "draft", FAIL, "t2")).toBe("needs_review");

        const task = await getTask(taskId);

        expect(task.status).toBe("needs_review");
        expect(task.activeCycle ?? undefined).toBeUndefined();
        expect(task.attemptCount).toBe(3);
        expect(task.lastRunThreadId).toBe("t2");
        expect(roundJobs()).toHaveLength(2);

        // A retried completion of an already-finished run is a no-op.
        expect(await verified(last.runId, "late", PASS)).toBeNull();
        expect(await statusOf(taskId)).toBe("needs_review");
    });

    it("announces a passed round in the chat it ran in when the task names a connection", async () => {
        const taskId = await insertTask({ activeCycle: "c1", deliverTo: "conn-1", status: "queued", title: "Weekly report" });
        const claimed = await claim(taskId, 0);

        await verified(claimed.runId, "answer", PASS, "thread-2");
        expect(announcements).toEqual([
            { connectionId: "conn-1", kind: "task", name: "Weekly report", runKey: claimed.runId, sourceId: taskId, threadId: "thread-2", userId: USER },
        ]);
    });

    it("announces nothing for a passed round of a task with no connection, or for a failed one", async () => {
        const quiet = await insertTask({ activeCycle: "c1", status: "queued" });

        const quietRound = await claim(quiet, 0);

        await verified(quietRound.runId, "answer", PASS, "thread-1");

        const failing = await insertTask({ activeCycle: "c2", deliverTo: "conn-1", status: "queued" });

        const failingRound = await claim(failing, 0, "c2");

        await complete({ outcome: { error: "The agent run failed.", kind: "error" }, runId: failingRound.runId, threadId: "thread-3" });
        expect(announcements).toEqual([]);
    });

    it("skips repairs when the verifier itself could not run, and records no verdict", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        expect(await complete({ outcome: { finalAnswer: "answer", kind: "unverified" }, runId: claimed.runId })).toBe("needs_review");
        expect(roundJobs()).toHaveLength(0);

        const run = await getTask(claimed.runId);

        expect(run).toMatchObject({ finalAnswer: "answer", status: "error" });
        expect(run.error).toMatch(UNVERIFIED_RE);
        expect("verdict" in run).toBe(false);
        expect(await getTask(taskId)).toMatchObject({ resultSummary: "answer", status: "needs_review" });
    });

    /** The `waitsForPerson` marker of each task notification: what the push filter reads (`notifications/push-events.ts`). */
    const waitMarkers = async (): Promise<unknown[]> =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("notifications").collect();

            return rows.filter((row: any) => row.type === "task").map((row: any) => row.waitsForPerson);
        });

    it("tells the push a round that needs review waits for the person", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        expect(await complete({ outcome: { finalAnswer: "answer", kind: "unverified" }, runId: claimed.runId })).toBe("needs_review");
        expect(await waitMarkers()).toStrictEqual([true]);
    });

    it("does not mark a round that errored as waiting for the person", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        await complete({ outcome: { error: "boom", kind: "error" }, runId: claimed.runId });

        expect(await waitMarkers()).toStrictEqual([undefined]);
    });

    it("fails the task on a run error", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        expect(await complete({ outcome: { error: "The agent run failed.", kind: "error" }, runId: claimed.runId })).toBe("failed");

        const task = await getTask(taskId);

        expect(task.status).toBe("failed");
        expect(task.lastError).toBe("The agent run failed.");
        expect(await inbox()).toStrictEqual([{ outcome: "failure", title: "Summary", type: "task" }]);
    });

    it("stops a recurring task's schedule on an error no later round can cure, keeping the schedule itself", async () => {
        const taskId = await insertTask({ activeCycle: "c1", cronExpression: "0 9 * * *", nextRunAt: 1000, recurring: true, status: "queued" });
        const claimed = await claim(taskId, 0);

        expect(await complete({ outcome: { counts: "permanent", error: "You left.", kind: "error" }, runId: claimed.runId })).toBe("failed");

        const task = await getTask(taskId);

        expect(task).toMatchObject({ cronExpression: "0 9 * * *", lastError: "You left.", schedulePaused: { reason: "You left." }, status: "failed" });
        expect("nextRunAt" in task).toBe(false);
        expect(await noticeBodies()).toStrictEqual(["Paused. You left."]);
    });
});

describe("completion", () => {
    it("marks the task done and queues a dependent whose last dependency this was", async () => {
        const first = await insertTask({ activeCycle: "c1", status: "queued" });
        const other = await insertTask({ status: "running", title: "Other" });
        const ready = await insertTask({ dependsOn: [first], status: "blocked", title: "Ready" });
        const waiting = await insertTask({ dependsOn: [first, other], status: "blocked", title: "Waiting" });

        const claimed = await claim(first, 0);

        expect(await verified(claimed.runId, "The summary.", PASS)).toBe("done");

        expect(await getTask(first)).toMatchObject({ resultSummary: "The summary.", status: "done" });
        const readyTask = await getTask(ready);

        expect(readyTask.status).toBe("queued");
        expect(readyTask.activeCycle).toEqual(expect.any(String));
        expect(await statusOf(waiting)).toBe("blocked");
        expect(roundJobs().map((job) => job.args.taskId)).toStrictEqual([ready]);
        expect(await inbox()).toStrictEqual([{ outcome: "success", title: "Summary", type: "task" }]);
    });

    it("leaves the chat of a finished run as it is when it is named late", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        await verified(claimed.runId, "The summary.", PASS, "thread-1");
        await runInternal(recordRunThread, { runId: claimed.runId, threadId: "thread-2" });

        expect(await getTask(claimed.runId)).toMatchObject({ threadId: "thread-1" });
    });

    it("discards a result that arrives after the cycle was cancelled", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });
        const claimed = await claim(taskId, 0);

        // What `cancelTask` does.
        await harness.run(async (ctx: any) => await patchById(ctx.db, "tasks", taskId as never, { activeCycle: undefined, status: "todo" }));

        expect(await verified(claimed.runId, "late", PASS)).toBe("cancelled");
        expect(await statusOf(taskId)).toBe("todo");
    });
});

describe("checkDueTasks", () => {
    it("re-queues a due recurring task at rest and advances its next run", async () => {
        const due = await insertTask({ cronExpression: "0 9 * * *", nextRunAt: 1000, recurring: true, status: "done" });
        const busy = await insertTask({ cronExpression: "0 9 * * *", nextRunAt: 1000, recurring: true, status: "needs_review" });

        await runInternal(checkDueTasks, {});

        const dueTask = await getTask(due);

        expect(dueTask.status).toBe("queued");
        expect(dueTask.nextRunAt).toBeGreaterThan(Date.now());
        const busyTask = await getTask(busy);

        expect(busyTask.status).toBe("needs_review");
        expect(busyTask.nextRunAt).toBeGreaterThan(Date.now());
        expect(busyTask.updatedAt).toBe(1);
        expect(roundJobs().map((job) => job.args)).toStrictEqual([expect.objectContaining({ origin: "schedule", taskId: due })]);
    });

    it("fails a round that stopped reporting", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued", updatedAt: 1 });
        const claimed = await claim(taskId, 0);

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { updatedAt: 1 }));
        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task.status).toBe("failed");
        expect(task.activeCycle ?? undefined).toBeUndefined();
        expect(await statusOf(claimed.runId)).toBe("error");
    });
});

describe("checkDueTasks missed and overlapping slots", () => {
    const HOUR = 60 * 60_000;
    const HOURLY = "0 * * * *";

    // Half past an hour, so no test here sees the clock cross an hourly slot between its setup and its sweep.
    beforeEach(() => {
        vi.useFakeTimers({ now: Date.UTC(2026, 10, 6, 12, 30), toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("starts exactly one catch-up run after a three-slot outage, then waits for the next future slot", async () => {
        const taskId = await insertTask({ cronExpression: HOURLY, nextRunAt: Date.now() - 3 * HOUR, recurring: true, status: "done" });

        await runInternal(checkDueTasks, {});

        expect(roundJobs()).toHaveLength(1);
        const task = await getTask(taskId);

        expect(task.status).toBe("queued");
        expect(task.nextRunAt).toBeGreaterThan(Date.now());
        expect(task.lastSkippedAt).toBeUndefined();

        // The catch-up finished at once; the next sweeps start nothing until the next slot.
        await harness.run(async (ctx: any) => await patchById(ctx.db, "tasks", taskId as never, { activeCycle: undefined, status: "done" }));
        await runInternal(checkDueTasks, {});
        await runInternal(checkDueTasks, {});

        expect(roundJobs()).toHaveLength(1);
    });

    it("fails a round that went silent during the outage before the slot, so the slot starts the catch-up", async () => {
        const taskId = await insertTask({
            activeCycle: "stuck",
            cronExpression: HOURLY,
            nextRunAt: Date.now() - 3 * HOUR,
            recurring: true,
            status: "running",
            updatedAt: Date.now() - 4 * HOUR,
        });

        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task.status).toBe("queued");
        expect(task.lastSkipReason).toBeUndefined();
        expect(roundJobs()).toHaveLength(1);
    });

    it("fails a dead round past the stale batch when its slot comes up, and starts the catch-up", async () => {
        const fourHoursAgo = Date.now() - 4 * HOUR;

        // More dead rounds than one stale batch fails, all older than the recurring one.
        for (let index = 0; index < 30; index += 1) {
            await insertTask({ activeCycle: `old-${String(index)}`, status: "running", title: `Old ${String(index)}`, updatedAt: fourHoursAgo - 1000 + index });
        }

        const taskId = await insertTask({
            activeCycle: "stuck",
            cronExpression: HOURLY,
            nextRunAt: Date.now() - 3 * HOUR,
            recurring: true,
            status: "running",
            updatedAt: fourHoursAgo,
        });

        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task.status).toBe("queued");
        expect(task.lastSkipReason).toBeUndefined();
        expect(roundJobs().map((job) => job.args.taskId)).toStrictEqual([taskId]);
    });

    it("keeps a trace of a round that never started, though the catch-up re-queues the task at once", async () => {
        const taskId = await insertTask({
            activeCycle: "lost",
            cronExpression: HOURLY,
            nextRunAt: Date.now() - HOUR,
            recurring: true,
            status: "queued",
            updatedAt: Date.now() - 2 * HOUR,
        });

        await runInternal(checkDueTasks, {});

        expect(await statusOf(taskId)).toBe("queued");
        expect(await inbox()).toStrictEqual([{ outcome: "failure", title: "Summary", type: "task" }]);
    });

    it("never lets a skipped task hold up the next due task in the batch", async () => {
        // A schedule that matches no date (30 February), skipped while it runs.
        const impossible = await insertTask({
            activeCycle: "c1",
            createdAt: Date.now() - 400 * 24 * HOUR,
            cronExpression: "0 0 30 2 *",
            nextRunAt: Date.now() - 300 * 24 * HOUR,
            recurring: true,
            status: "running",
            title: "Impossible",
            updatedAt: Date.now() - 60_000,
        });
        const next = await insertTask({ cronExpression: HOURLY, nextRunAt: Date.now() - HOUR, recurring: true, status: "done", title: "Next" });
        const started = performance.now();

        await runInternal(checkDueTasks, {});

        expect(performance.now() - started).toBeLessThan(5000);
        expect(roundJobs().map((job) => job.args.taskId)).toStrictEqual([next]);

        const skipped = await getTask(impossible);

        expect(skipped.status).toBe("running");
        expect(skipped.nextRunAt).toBeGreaterThan(Date.now());
        expect(skipped.lastSkippedAt).toBeUndefined();
    });

    it("records the first slot of a task found blocked like any later skipped slot", async () => {
        const slot = Math.floor(Date.now() / HOUR) * HOUR;
        const dependency = await insertTask({ title: "Dependency" });
        const taskId = await insertTask({ cronExpression: HOURLY, dependsOn: [dependency], nextRunAt: slot, recurring: true, status: "todo" });

        await runInternal(checkDueTasks, {});

        expect(await getTask(taskId)).toMatchObject({ lastSkippedAt: slot, lastSkipReason: "blocked", status: "blocked" });
        expect(roundJobs()).toHaveLength(0);
    });

    it("records no slot from before the task was created", async () => {
        const latest = Math.floor(Date.now() / HOUR) * HOUR;
        const taskId = await insertTask({
            createdAt: latest - 90 * 60_000,
            cronExpression: HOURLY,
            nextRunAt: latest - 5 * HOUR,
            recurring: true,
            status: "needs_review",
        });

        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task.lastSkippedAt).toBe(latest);
        expect(task.lastSkippedAt).toBeGreaterThanOrEqual(task.createdAt);
    });

    it("records a slot that falls while the previous run is still going, without touching updatedAt", async () => {
        const slot = Math.floor(Date.now() / HOUR) * HOUR;
        const lastSignOfLife = Date.now() - 5 * 60_000;
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: HOURLY,
            nextRunAt: slot,
            recurring: true,
            status: "running",
            updatedAt: lastSignOfLife,
        });

        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task).toMatchObject({ activeCycle: "c1", lastSkippedAt: slot, lastSkipReason: "still_running", status: "running", updatedAt: lastSignOfLife });
        expect(task.nextRunAt).toBeGreaterThan(Date.now());
        expect(roundJobs()).toHaveLength(0);
    });

    it("records the latest of the slots missed while the last result waits on a review", async () => {
        const latest = Math.floor(Date.now() / HOUR) * HOUR;
        const taskId = await insertTask({ cronExpression: HOURLY, nextRunAt: latest - 3 * HOUR, recurring: true, status: "needs_review" });

        await runInternal(checkDueTasks, {});

        expect(await getTask(taskId)).toMatchObject({ lastSkippedAt: latest, lastSkipReason: "awaiting_review", status: "needs_review" });
    });
});

describe("a paused owner", () => {
    const pauseEverything = async () =>
        await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: Date.now(), userId: USER }));

    it("skips a due slot for good, and claims and charges no queued round", async () => {
        const slot = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        const due = await insertTask({ cronExpression: "0 * * * *", nextRunAt: slot, recurring: true, status: "todo" });
        const queued = await insertTask({ activeCycle: "c1", status: "queued" });

        await pauseEverything();
        await runInternal(checkDueTasks, {});

        await expect(getTask(due)).resolves.toMatchObject({ lastSkippedAt: slot, lastSkipReason: "paused", status: "todo" });
        await expect(claim(queued, 0)).resolves.toBeNull();
        await expect(statusOf(queued)).resolves.toBe("queued");
        expect(roundJobs()).toHaveLength(0);
    });
});

describe("a task that waits after each run", () => {
    const NOW = Date.UTC(2026, 10, 6, 12, 30);
    const WAIT_MS = 45 * 60_000;
    const waiting = { nextRunAt: NOW, recurring: true, waitAfterRunMinutes: 45 };

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const later = (minutes: number) => {
        vi.setSystemTime(Date.now() + minutes * 60_000);
    };

    const startedRound = async (overrides: Record<string, unknown> = {}) => {
        const taskId = await insertTask({ ...waiting, status: "done", ...overrides });

        await runInternal(checkDueTasks, {});

        const { activeCycle } = await getTask(taskId);
        const claimed = await claim(taskId, 0, activeCycle);

        return { runId: claimed.runId as string, taskId };
    };

    it.each([
        ["passed", { finalAnswer: "Done", kind: "verified", verdict: PASS }, "done"],
        ["failed", { error: "The provider is down.", kind: "error" }, "failed"],
        ["needs a review", { finalAnswer: "Half done", kind: "unverified" }, "needs_review"],
    ])("counts the wait from the moment a run that %s ended, not from its start", async (_name, outcome, status) => {
        const { runId, taskId } = await startedRound();

        // Longer than the wait itself: the sweep finds the task due while it runs, starts nothing and calls nothing skipped.
        later(50);
        await runInternal(checkDueTasks, {});
        expect(await getTask(taskId)).toMatchObject({ nextRunAt: Date.now() + WAIT_MS, status: "running" });
        expect(await getTask(taskId)).not.toHaveProperty("lastSkipReason");
        expect(roundJobs()).toHaveLength(1);

        later(7);
        await complete({ outcome, runId });
        expect(await getTask(taskId)).toMatchObject({ nextRunAt: Date.now() + WAIT_MS, status });
    });

    it("starts again after the wait, and not a minute before", async () => {
        const { runId, taskId } = await startedRound();

        await verified(runId, "Done", PASS);
        later(44);
        await runInternal(checkDueTasks, {});
        expect(await statusOf(taskId)).toBe("done");

        later(1);
        await runInternal(checkDueTasks, {});
        expect(await statusOf(taskId)).toBe("queued");
        expect(roundJobs()).toHaveLength(2);
    });

    it.each(["queued", "running"])("fails a %s round that went silent, waits, and runs again", async (status) => {
        const taskId = await insertTask({ ...waiting, activeCycle: "c1", nextRunAt: NOW - 1000, status, updatedAt: NOW - 2 * 60 * 60_000 });

        await runInternal(checkDueTasks, {});
        expect(await getTask(taskId)).toMatchObject({ nextRunAt: NOW + WAIT_MS, status: "failed" });
        expect(roundJobs()).toHaveLength(0);

        later(45);
        await runInternal(checkDueTasks, {});
        expect(await statusOf(taskId)).toBe("queued");
    });

    it("tries again after the wait when the round was refused, and stops only where no later round can succeed", async () => {
        users.set(USER, { isAnonymous: true });
        const refused = await insertTask({ ...waiting, activeCycle: "c1", status: "queued" });

        await claim(refused, 0);
        expect(await getTask(refused)).toMatchObject({ nextRunAt: NOW + WAIT_MS, status: "failed" });

        users.set(USER, {});
        const left = await insertTask({ ...waiting, activeCycle: "c2", organizationId: "org-1", status: "queued" });

        await claim(left, 0, "c2");
        expect(await statusOf(left)).toBe("failed");
        expect(await getTask(left)).not.toHaveProperty("nextRunAt");
    });

    it("says why nothing started at the end of a wait, and keeps a later time to look again", async () => {
        const dependency = await insertTask({ title: "Dependency" });
        const blocked = await insertTask({ ...waiting, dependsOn: [dependency], status: "todo" });
        const review = await insertTask({ ...waiting, status: "needs_review" });

        await runInternal(checkDueTasks, {});

        expect(await getTask(blocked)).toMatchObject({ lastSkippedAt: NOW, lastSkipReason: "blocked", nextRunAt: NOW + WAIT_MS, status: "blocked" });
        expect(await getTask(review)).toMatchObject({ lastSkippedAt: NOW, lastSkipReason: "awaiting_review", nextRunAt: NOW + WAIT_MS });
    });

    it("starts when the pause its wait ended in is over, unlike a slot of the clock", async () => {
        const waited = await insertTask({ ...waiting, status: "done", updatedAt: NOW - WAIT_MS, waitAfterRunMinutes: 30 * 24 * 60 });
        const clock = await insertTask({ cronExpression: "0 * * * *", nextRunAt: NOW, recurring: true, status: "done" });
        const pauseId: string = await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: NOW, userId: USER }));

        await runInternal(checkDueTasks, {});
        expect(await getTask(waited)).toMatchObject({ lastSkipReason: "paused", status: "done" });

        later(10);
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("aiUserPreferences", pauseId);
            await releaseHeldTasks({ ...ctx, db: ctx.db, now: Date.now() }, USER);
        });
        await runInternal(checkDueTasks, {});

        expect(await statusOf(waited)).toBe("queued");
        expect(await statusOf(clock)).toBe("done");
    });
});

describe("a failed run", () => {
    it("shows failed, keeps no earlier result as its own, and notifies a failure", async () => {
        const taskId = await insertTask({ activeCycle: "c1", resultSummary: "Yesterday's summary", status: "queued" });
        const claimed = await claim(taskId, 0);

        expect(await complete({ outcome: { error: "The provider is down.", kind: "error" }, runId: claimed.runId, threadId: "thread-2" })).toBe("failed");

        const task = await getTask(taskId);

        expect(task).toMatchObject({ lastError: "The provider is down.", lastRunThreadId: "thread-2", status: "failed" });
        expect(task.resultSummary).toBeUndefined();
        expect(await statusOf(claimed.runId)).toBe("error");
        expect(await inbox()).toStrictEqual([expect.objectContaining({ outcome: "failure", type: "task" })]);
    });

    it("drops an earlier result when a stale round is failed", async () => {
        const taskId = await insertTask({ activeCycle: "c1", resultSummary: "Yesterday's summary", status: "queued", updatedAt: 1 });

        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        expect(task.status).toBe("failed");
        expect(task.resultSummary).toBeUndefined();
    });
});

describe("claimRound destination and effort", () => {
    const insertThread = async (fields: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Task: Summary", userId: USER, ...fields }));

    it("continues run 1's thread on run 2 of a recurring task set to continue, with the task's effort", async () => {
        const thread = await insertThread();
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            reasoningEffort: 75,
            recurring: true,
            runDestination: "continue_thread",
            status: "queued",
        });

        const claimed = await claim(taskId, 0);

        expect(claimed).toMatchObject({ continueThreadId: thread, reasoningEffort: 75 });
        expect(claimed.freshContext).toBeUndefined();
    });

    it("asks for a fresh context on a task set to one thread with a fresh context per run", async () => {
        const thread = await insertThread();
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            recurring: true,
            runDestination: "fresh_context",
            status: "queued",
        });

        expect(await claim(taskId, 0)).toMatchObject({ contextDivider: true, continueThreadId: thread, freshContext: true });
    });

    it("starts a new thread after the task moved to another project", async () => {
        readableProjects.set("project-new", {});

        const thread = await insertThread({ projectId: "project-old" });
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            projectId: "project-new",
            recurring: true,
            runDestination: "continue_thread",
            status: "queued",
        });

        const claimed = await claim(taskId, 0);

        expect(claimed.continueThreadId).toBeUndefined();
        expect(claimed.projectId).toBe("project-new");
    });

    it("gives the run the project's own instructions, re-read right before the run, and nothing once access is gone", async () => {
        readableProjects.set("project-a", { context: "Write for the finance team." });

        const taskId = await insertTask({ activeCycle: "c1", projectId: "project-a", status: "queued" });
        const runProject = async (): Promise<unknown> => await harness.run(async (ctx: any) => await ctx.runQuery(runProjectFor, { taskId }));

        expect(await claim(taskId, 0)).toMatchObject({ projectId: "project-a" });
        expect(await runProject()).toStrictEqual({ context: "Write for the finance team.", projectId: "project-a" });

        // The owner left the project's organization between the claim and the run.
        readableProjects.delete("project-a");
        expect(await runProject()).toBeNull();
    });

    it("continues a repair round in the thread its cycle's previous round ran in", async () => {
        const kept = await insertThread();
        const fallback = await insertThread();
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: kept,
            recurring: true,
            runDestination: "continue_thread",
            status: "running",
        });

        // Round 0 fell back to a new chat (the kept one was busy) and did not pass the verifier.
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("taskRuns", {
                    cycle: "c1",
                    origin: "schedule",
                    round: 0,
                    startedAt: 1,
                    status: "failed",
                    taskId,
                    threadId: fallback,
                    userId: USER,
                }),
        );

        const claimed = await claim(taskId, 1);

        expect(claimed.continueThreadId).toBe(fallback);

        // Completing the repair in the fallback thread leaves the task on its kept thread.
        await complete({
            keepLastThread: claimed.keepLastThread,
            outcome: { finalAnswer: "Fixed", kind: "verified", verdict: PASS },
            runId: claimed.runId,
            threadId: fallback,
        });
        expect(await getTask(taskId)).toMatchObject({ lastRunThreadId: kept, status: "done" });
    });

    it("gives a fresh-context repair round the attempt it repairs, which its context does not hold", async () => {
        const thread = await insertThread();
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            recurring: true,
            runDestination: "fresh_context",
            status: "running",
        });

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("taskRuns", {
                    cycle: "c1",
                    finalAnswer: "Draft one",
                    origin: "schedule",
                    round: 0,
                    startedAt: 1,
                    status: "failed",
                    taskId,
                    threadId: thread,
                    userId: USER,
                    verdict: FAIL,
                }),
        );

        const claimed = await claim(taskId, 1);

        expect(claimed).toMatchObject({ freshContext: true, repair: { previousAnswer: "Draft one", reasons: FAIL.reasons } });
    });

    it("starts a new thread instead of writing into a locked chat, and records why", async () => {
        const thread = await insertThread({ lockedAt: 1 });
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            recurring: true,
            runDestination: "continue_thread",
            status: "queued",
        });

        const claimed = await claim(taskId, 0);
        const task = await getTask(taskId);

        expect(claimed.continueThreadId).toBeUndefined();
        expect(claimed.keepLastThread).toBe(true);
        expect(task.lastRunNotice).toMatchObject({ reason: "thread_locked" });
    });

    it("keeps the task's thread when a run fell back for a passing reason, and hands over otherwise", async () => {
        const keep = await insertTask({ activeCycle: "c1", lastRunThreadId: "thread-kept", status: "queued" });
        const kept = await claim(keep, 0);

        await complete({
            keepLastThread: true,
            outcome: { finalAnswer: "Done", kind: "verified", verdict: PASS },
            runId: kept.runId,
            threadId: "thread-fallback",
        });
        expect(await getTask(keep)).toMatchObject({ lastRunThreadId: "thread-kept", status: "done" });

        const hand = await insertTask({ activeCycle: "c2", lastRunThreadId: "thread-gone", status: "queued" });
        const handed = await claim(hand, 0, "c2");

        await complete({ outcome: { finalAnswer: "Done", kind: "verified", verdict: PASS }, runId: handed.runId, threadId: "thread-new" });
        expect(await getTask(hand)).toMatchObject({ lastRunThreadId: "thread-new" });
    });

    it("keeps a cancelled round's late action out of the kept thread, which may be the newer cycle's", async () => {
        const thread = await insertThread();
        const taskId = await insertTask({
            activeCycle: "c-new",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            recurring: true,
            runDestination: "continue_thread",
            status: "running",
        });
        const problem = async (cycle: string): Promise<unknown> =>
            await harness.run(async (ctx: any) => await ctx.runQuery(runThreadProblem, { cycle, round: 0, taskId, threadId: thread }));

        expect(await problem("c-old")).toBe("thread_unavailable");
        expect(await problem("c-new")).toBeNull();
    });

    it("never lets a cancelled round's late action overwrite a newer run's notice", async () => {
        const taskId = await insertTask({ activeCycle: "c-new", lastRunNotice: { at: 1, reason: "project_unwritable" }, status: "running" });

        await runInternal(recordRunNotice, { cycle: "c-old", reason: "thread_busy", taskId });
        expect(await getTask(taskId)).toMatchObject({ lastRunNotice: { reason: "project_unwritable" } });

        await runInternal(recordRunNotice, { cycle: "c-new", reason: "thread_busy", taskId });
        expect(await getTask(taskId)).toMatchObject({ lastRunNotice: { reason: "thread_busy" } });
    });

    it("keeps the notice of the run's first round through a repair round", async () => {
        const taskId = await insertTask({
            activeCycle: "c1",
            lastRunNotice: { at: 1, reason: "thread_locked" },
            status: "running",
        });

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("taskRuns", { cycle: "c1", origin: "schedule", round: 0, startedAt: 1, status: "failed", taskId, userId: USER }),
        );
        const claimed = await claim(taskId, 1);
        const task = await getTask(taskId);

        expect(claimed).not.toBeNull();
        expect(task.lastRunNotice).toMatchObject({ reason: "thread_locked" });
    });

    it("names the project of a task for its sub-agents, whether or not it still exists, and throws for another person's or a missing task", async () => {
        const toolProject = async (taskId: string, userId = USER): Promise<unknown> =>
            await harness.run(async (ctx: any) => await ctx.runQuery(getTaskToolProject, { taskId, userId }));
        const named = await insertTask({ projectId: "project-gone" });
        const none = await insertTask();

        expect(await toolProject(named)).toBe("project-gone");
        expect(await toolProject(none)).toBeNull();
        await expect(toolProject(named, "user-b")).rejects.toThrow(TASK_UNREADABLE_RE);
        await expect(toolProject("not-a-task")).rejects.toThrow(TASK_UNREADABLE_RE);
    });

    it("files nothing in a project the owner can no longer read, and leaves its thread", async () => {
        const thread = await insertThread({ projectId: "project-left" });
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            lastRunThreadId: thread,
            projectId: "project-left",
            recurring: true,
            runDestination: "continue_thread",
            status: "queued",
        });

        const claimed = await claim(taskId, 0);

        expect(claimed.projectId).toBeUndefined();
        // Filing is gone, the tool policy is not: the run still names the project the owner's own choice of servers is kept for.
        expect(claimed.toolProjectId).toBe("project-left");
        expect(claimed.continueThreadId).toBeUndefined();

        const task = await getTask(taskId);

        expect(task.lastRunNotice).toMatchObject({ reason: "project_unwritable" });
    });

    it("starts a new thread each run by default", async () => {
        const thread = await insertThread();
        const taskId = await insertTask({ activeCycle: "c1", cronExpression: "0 9 * * *", lastRunThreadId: thread, recurring: true, status: "queued" });

        const claimed = await claim(taskId, 0);

        expect(claimed.continueThreadId).toBeUndefined();
    });
});

describe("claim refusals", () => {
    /** The rounds that started: a refused one leaves a row too, as an error. */
    const runCount = async (): Promise<number> => {
        const runs: { status: string }[] = await harness.run(async (ctx: any) => await ctx.db.query("taskRuns").collect());

        return runs.filter((run) => run.status === "running").length;
    };

    it("drops the cycle without running while the account is being deleted", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: USER,
                }),
        );

        expect(await claim(taskId, 0)).toBeNull();
        expect(await runCount()).toBe(0);

        const task = await getTask(taskId);

        expect(task.status).toBe("todo");
        expect(task.activeCycle ?? undefined).toBeUndefined();
    });

    it("still runs after a deletion request that failed or was cancelled", async () => {
        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "cancelled", userEmail: "a@example.com", userId: USER }),
        );

        expect(await claim(taskId, 0)).not.toBeNull();
    });

    it("fails the task for an anonymous account", async () => {
        users.set(USER, { isAnonymous: true });

        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });

        expect(await claim(taskId, 0)).toBeNull();
        expect(await runCount()).toBe(0);
        expect(await getTask(taskId)).toMatchObject({ lastError: ANONYMOUS_TASKS_MESSAGE, status: "failed" });
    });

    it("fails the task when its model is not one the picker offers", async () => {
        const taskId = await insertTask({ activeCycle: "c1", model: "not-a-registry-model", status: "queued" });

        expect(await claim(taskId, 0)).toBeNull();
        const task = await getTask(taskId);

        expect(task.status).toBe("failed");
        expect(task.lastError).toMatch(MODEL_GONE_RE);
    });

    it("charges every round to the daily limits and refuses once they are spent", async () => {
        // `tasks/dailyRuns:free` is the tighter of the two for a free account.
        const limit = 10;
        let claimed = 0;

        for (let index = 0; index <= limit; index += 1) {
            const taskId = await insertTask({ activeCycle: `c${String(index)}`, status: "queued" });

            if (await claim(taskId, 0, `c${String(index)}`)) {
                claimed += 1;
            } else {
                expect(await getTask(taskId)).toMatchObject({ lastError: DAILY_LIMIT_MESSAGE, status: "failed" });
            }
        }

        expect(claimed).toBe(limit);
        expect(await runCount()).toBe(limit);
    });

    it("stops a task whose owner left its organization, charging nothing", async () => {
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            nextRunAt: 1000,
            organizationId: "org-left",
            recurring: true,
            status: "queued",
        });

        expect(await claim(taskId, 0)).toBeNull();
        expect(await runCount()).toBe(0);

        const task = await getTask(taskId);

        expect(task).toMatchObject({
            cronExpression: "0 9 * * *",
            lastError: LEFT_ORGANIZATION_MESSAGE,
            schedulePaused: { reason: LEFT_ORGANIZATION_MESSAGE },
            status: "failed",
        });
        expect("nextRunAt" in task).toBe(false);
        expect(await inbox()).toStrictEqual([{ outcome: "failure", title: "Summary", type: "task" }]);
    });

    it("stops a task whose owner left its organization even when its model is gone too, instead of retrying every slot", async () => {
        const taskId = await insertTask({
            activeCycle: "c1",
            cronExpression: "0 9 * * *",
            model: "not-a-registry-model",
            nextRunAt: 1000,
            organizationId: "org-left",
            recurring: true,
            status: "queued",
        });

        expect(await claim(taskId, 0)).toBeNull();

        const task = await getTask(taskId);

        // The permanent stop wins: the model's refusal alone would keep the schedule for now.
        expect(task).toMatchObject({ lastError: LEFT_ORGANIZATION_MESSAGE, schedulePaused: { reason: LEFT_ORGANIZATION_MESSAGE }, status: "failed" });
        expect("nextRunAt" in task).toBe(false);
    });

    it("refuses a coding-agent task under a cap below auto without charging, and keeps it scheduled", async () => {
        members.add(`org-capped:${USER}`);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                    organizationId: "org-capped",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );

        const codingAgent = { agent: "codex", repoUrl: "https://github.com/example/repo" };

        // As many refusals as the daily limit allows: a charged refusal would leave nothing for the task after them.
        for (let index = 0; index < 10; index += 1) {
            const taskId = await insertTask({
                activeCycle: `c${String(index)}`,
                codingAgent,
                cronExpression: "0 9 * * *",
                nextRunAt: 1000,
                organizationId: "org-capped",
                recurring: true,
                status: "queued",
            });

            expect(await claim(taskId, 0, `c${String(index)}`)).toBeNull();
            expect(await getTask(taskId)).toMatchObject({ lastError: CODING_AGENT_CAPPED_MESSAGE, nextRunAt: 1000, status: "failed" });
        }

        expect(await claim(await insertTask({ activeCycle: "c-last", status: "queued" }), 0, "c-last")).not.toBeNull();
    });

    it("refuses a coding-agent task under a supervised thread mode ceiling, and starts one under an auto ceiling", async () => {
        members.add(`org-ceiling:${USER}`);
        members.add(`org-ceiling-auto:${USER}`);
        await harness.run(async (ctx: any) => {
            for (const [organizationId, maxThreadMode] of [
                ["org-ceiling", "supervised"],
                ["org-ceiling-auto", "auto"],
            ] as const) {
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ maxThreadMode, schemaVersion: 1 }),
                    organizationId,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                });
            }
        });

        const codingAgent = { agent: "codex", repoUrl: "https://github.com/example/repo" };
        const refused = await insertTask({ activeCycle: "c1", codingAgent, organizationId: "org-ceiling", status: "queued" });
        const allowed = await insertTask({ activeCycle: "c2", codingAgent, organizationId: "org-ceiling-auto", status: "queued" });

        expect(await claim(refused, 0, "c1")).toBeNull();
        expect(await getTask(refused)).toMatchObject({ lastError: CODING_AGENT_CAPPED_MESSAGE, status: "failed" });
        expect(await claim(allowed, 0, "c2")).toMatchObject({ codingAgent: { agent: "codex" } });
    });

    it("refuses a coding-agent task whose policy no longer parses", async () => {
        members.add(`org-broken:${USER}`);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("organizationPolicies", {
                    document: "{ not a policy",
                    organizationId: "org-broken",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );

        const taskId = await insertTask({
            activeCycle: "c1",
            codingAgent: { agent: "codex", repoUrl: "https://github.com/example/repo" },
            organizationId: "org-broken",
            status: "queued",
        });

        expect(await claim(taskId, 0)).toBeNull();
    });

    it("lets a member's coding-agent task start when the cap is auto", async () => {
        members.add(`org-open:${USER}`);

        const taskId = await insertTask({
            activeCycle: "c1",
            codingAgent: { agent: "codex", repoUrl: "https://github.com/example/repo" },
            organizationId: "org-open",
            status: "queued",
        });

        expect(await claim(taskId, 0)).toMatchObject({ codingAgent: { agent: "codex" }, organizationId: "org-open" });
    });

    it("does not charge an admin", async () => {
        users.set(USER, { role: "admin" });

        for (let index = 0; index < 12; index += 1) {
            const taskId = await insertTask({ activeCycle: `c${String(index)}`, status: "queued" });

            expect(await claim(taskId, 0, `c${String(index)}`)).not.toBeNull();
        }
    });
});

describe("stuck blocked tasks", () => {
    const DAY = 24 * 60 * 60_000;
    const T0 = Date.UTC(2026, 10, 6, 12, 30);
    const STOPPED = { by: "computer", how: "stopped" };

    beforeEach(() => {
        vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const stuckNotices = async (): Promise<{ outcome?: string; title: string; type: string }[]> => {
        const rows = await inbox();

        return rows.filter((row) => row.type === "task_stuck");
    };

    /** The stored body of each stuck notice: `inbox()` drops the body, so the privacy check reads it here. */
    const stuckNoticeBodies = async (): Promise<unknown[]> =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("notifications").collect();

            return rows.filter((row: any) => row.type === "task_stuck").map((row: any) => row.body);
        });

    const sweepAt = async (at: number): Promise<void> => {
        vi.setSystemTime(at);
        await runInternal(checkDueTasks, {});
    };

    it("asks the owner once at 2 idle days, in the inbox, and names the task only", async () => {
        const dependency = await insertTask({ status: "todo", title: "First" });
        const taskId = await insertTask({ dependsOn: [dependency], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY - 1);
        expect(await stuckNotices()).toStrictEqual([]);

        await sweepAt(T0 + 2 * DAY);
        await sweepAt(T0 + 3 * DAY);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Waiting", type: "task_stuck" }]);
        expect(await stuckNoticeBodies()).toStrictEqual([undefined]);
        const task = await getTask(taskId);

        expect(task.stuckNotice).toStrictEqual({ days: 2, since: T0 });
        expect(task.stuckCheckAt).toBe(T0 + 7 * DAY);
        // The notice is not progress: the idle clock keeps running from the last real change.
        expect(task.updatedAt).toBe(T0);
        expect(task.status).toBe("blocked");
    });

    it("finds a due task behind more rows than one sweep reads, when those rows have no check armed", async () => {
        for (let index = 0; index < 30; index += 1) {
            await insertTask({ dependsOn: ["missing"], status: "blocked", title: `Idle ${index}`, updatedAt: T0 });
        }

        await insertTask({ dependsOn: ["missing"], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Due", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Due", type: "task_stuck" }]);
    });

    it("leaves a failed recurring task to its next slot, and checks it again after that slot", async () => {
        const taskId = await insertTask({
            lastError: "boom",
            nextRunAt: T0 + 5 * DAY,
            recurring: true,
            status: "failed",
            stuckCheckAt: T0 + 2 * DAY,
            title: "Weekly",
            updatedAt: T0,
        });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);

        const task = await getTask(taskId);

        expect(task.stuckCheckAt).toBe(T0 + 6 * DAY);
    });

    it("sends the notice again when its write fails, instead of counting the level as sent", async () => {
        const dependency = await insertTask({ status: "todo", title: "First" });
        const taskId = await insertTask({ dependsOn: [dependency], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        try {
            noticeWrites.failing = true;
            await sweepAt(T0 + 2 * DAY);
        } finally {
            noticeWrites.failing = false;
        }

        expect(await stuckNotices()).toStrictEqual([]);

        const failed = await getTask(taskId);

        expect(failed.stuckNotice).toBeUndefined();

        await sweepAt(T0 + 2 * DAY + 60 * 60_000);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Waiting", type: "task_stuck" }]);

        const retried = await getTask(taskId);

        expect(retried.stuckNotice).toStrictEqual({ days: 2, since: T0 });
    });

    it("does not notify a blocked task whose only open dependency is a failed recurring task on its schedule", async () => {
        const weekly = await insertTask({
            lastError: "boom",
            nextRunAt: T0 + 5 * DAY,
            recurring: true,
            status: "failed",
            title: "Weekly",
            updatedAt: T0,
        });
        const taskId = await insertTask({ dependsOn: [weekly], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);

        const task = await getTask(taskId);

        expect(task.stuckCheckAt).toBe(T0 + 6 * DAY);
    });

    it("does not notify a task that waits, through a blocked task, on the owner's review", async () => {
        const review = await insertTask({ status: "needs_review", title: "Review", updatedAt: T0 });
        const middle = await insertTask({ dependsOn: [review], status: "blocked", title: "Middle", updatedAt: T0 });
        const taskId = await insertTask({ dependsOn: [middle], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);

        const waiting = await getTask(taskId);

        expect(waiting.stuckCheckAt).toBe(T0 + 3 * DAY);
    });

    it("asks the owner about a failed task once, not about each task waiting behind it", async () => {
        const failed = await insertTask({ lastError: "boom", status: "failed", stuckCheckAt: T0 + 2 * DAY, title: "Broken", updatedAt: T0 });

        await insertTask({ dependsOn: [failed], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Behind one", updatedAt: T0 });
        await insertTask({ dependsOn: [failed], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Behind two", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Broken", type: "task_stuck" }]);
    });

    it.each([
        ["nothing starts it again: looks daily", {}, T0 + 3 * DAY],
        ["it repeats: looks after its next slot", { nextRunAt: T0 + 5 * DAY, recurring: true }, T0 + 6 * DAY],
    ])("does not notify a task behind one that was stopped, and %s", async (_what, more, next) => {
        const stopped = await insertTask({ lastEnd: STOPPED, status: "todo", stuckCheckAt: T0 + 4 * DAY, title: "Stopped", updatedAt: T0, ...more });
        const taskId = await insertTask({ dependsOn: [stopped], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);
        await expect(getTask(taskId)).resolves.toMatchObject({ stuckCheckAt: next });
    });

    it.each([
        ["nobody answered it", { lastError: "It was stopped: nobody answered." }],
        ["the owner stopped it themselves", {}],
    ])("asks about a stopped task after 2 and 7 days and never about the one behind it: %s", async (_what, more) => {
        const stopped = await insertTask({ lastEnd: STOPPED, status: "todo", stuckCheckAt: T0 + 2 * DAY, title: "Stopped", updatedAt: T0, ...more });

        await insertTask({ dependsOn: [stopped], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Behind", updatedAt: T0 });

        for (const [day, sent] of [
            [2, 1],
            [3, 1],
            [7, 2],
            [8, 2],
            [9, 2],
        ] as const) {
            await sweepAt(T0 + day * DAY);

            const told = await stuckNotices();

            expect(told.map(({ title }) => title)).toStrictEqual(["Stopped", "Stopped"].slice(0, sent));
        }
    });

    it("leaves a task alone that the owner stopped and nothing waits behind, and asks about one that comes to wait for it later", async () => {
        const stopped = await insertTask({ lastEnd: STOPPED, status: "todo", stuckCheckAt: T0 + 2 * DAY, title: "Stopped", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);
        await expect(getTask(stopped)).resolves.not.toHaveProperty("stuckCheckAt");
        await insertTask({ dependsOn: [stopped], status: "blocked", stuckCheckAt: T0 + 5 * DAY, title: "Later", updatedAt: T0 + 3 * DAY });
        await sweepAt(T0 + 5 * DAY);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Later", type: "task_stuck" }]);
    });

    it("never asks about a task that is only not started", async () => {
        const taskId = await insertTask({ status: "todo", stuckCheckAt: T0 + 2 * DAY, title: "Idea", updatedAt: T0 });

        await insertTask({ dependsOn: [taskId], status: "todo", title: "Next", updatedAt: T0 });
        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);
        await expect(getTask(taskId)).resolves.not.toHaveProperty("stuckCheckAt");
    });

    it("asks once more at 7 idle days, and not again within that episode", async () => {
        const dependency = await insertTask({ status: "todo", title: "First" });

        await insertTask({ dependsOn: [dependency], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);
        await sweepAt(T0 + 6 * DAY);
        expect(await stuckNotices()).toHaveLength(1);

        await sweepAt(T0 + 7 * DAY);
        await sweepAt(T0 + 30 * DAY);

        expect(await stuckNotices()).toHaveLength(2);
    });

    it("restarts the ladder after progress, so a later stall escalates again", async () => {
        const dependency = await insertTask({ status: "todo", title: "First" });
        // Queued from day 2 on: the sweep at day 2 would otherwise fail it as a stale round.
        const progress = await insertTask({ activeCycle: "c1", status: "queued", title: "Progress", updatedAt: T0 + 2 * DAY });

        const waiting = await insertTask({ dependsOn: [dependency, progress], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);
        expect(await stuckNotices()).toHaveLength(1);

        // One of its dependencies finishes while the other is still open: progress, so the ladder restarts.
        vi.setSystemTime(T0 + 3 * DAY);
        const claimed = await claim(progress, 0);

        expect(await verified(claimed.runId, "Done.", PASS)).toBe("done");

        const waitingTask = await getTask(waiting);

        expect(waitingTask.updatedAt).toBe(T0 + 3 * DAY);
        expect(waitingTask.stuckCheckAt).toBe(T0 + 5 * DAY);
        expect(await statusOf(waiting)).toBe("blocked");

        await sweepAt(T0 + 4 * DAY);
        expect(await stuckNotices()).toHaveLength(1);

        await sweepAt(T0 + 5 * DAY);

        expect(await stuckNotices()).toHaveLength(2);
    });

    it("notifies a task whose twenty direct dependencies include one that a blocked dependency points back to", async () => {
        const others: string[] = [];

        for (let index = 1; index < 20; index += 1) {
            others.push(await insertTask({ status: "todo", title: `Done ${index}` }));
        }

        // Its blocked dependency points back to one the search has already read: nothing unread is left to wait on.
        const blocked = await insertTask({ dependsOn: [others[0]!], status: "blocked", title: "Middle", updatedAt: T0 });

        await insertTask({ dependsOn: [blocked, ...others], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Root", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([{ outcome: undefined, title: "Root", type: "task_stuck" }]);
    });

    it("does not notify a task whose chain is longer than the search reads, since the chain may end in a review", async () => {
        const review = await insertTask({ status: "needs_review", title: "Review", updatedAt: T0 });
        let previous = review;

        for (let index = 0; index < 25; index += 1) {
            previous = await insertTask({ dependsOn: [previous], status: "blocked", title: `Link ${index}`, updatedAt: T0 });
        }

        await insertTask({ dependsOn: [previous], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "End", updatedAt: T0 });

        await sweepAt(T0 + 2 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);
    });

    it("does not escalate a task waiting on a dependency that needs the owner's review", async () => {
        const dependency = await insertTask({ status: "needs_review", title: "Review me" });

        await insertTask({ dependsOn: [dependency], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting", updatedAt: T0 });
        await sweepAt(T0 + 8 * DAY);

        expect(await stuckNotices()).toStrictEqual([]);
    });
});

describe("checkDueTasks fairness", () => {
    it("caps each user per sweep, so one user's backlog cannot starve another", async () => {
        users.set("user-b", {});

        // User A's tasks are all due EARLIER than user B's one.
        for (let index = 0; index < 10; index += 1) {
            await insertTask({ cronExpression: "0 9 * * *", nextRunAt: 100 + index, recurring: true, status: "done", title: `A${String(index)}` });
        }

        const other = await insertTask({ cronExpression: "0 9 * * *", nextRunAt: 5000, recurring: true, status: "done", userId: "user-b" });

        await runInternal(checkDueTasks, {});

        const started = roundJobs().map((job) => job.args.taskId);

        expect(started).toContain(other);
        expect(started).toHaveLength(MAX_RECURRENCES_PER_USER_PER_SWEEP + 1);

        // The ones left over are still due, so the next sweep serves them.
        const rows: any[] = await harness.run(async (ctx: any) => await ctx.db.query("tasks").collect());
        const leftOver = rows.filter((task) => task.userId === USER && task.status === "done");

        expect(leftOver).toHaveLength(10 - MAX_RECURRENCES_PER_USER_PER_SWEEP);
        expect(leftOver.every((task: any) => task.nextRunAt < 1000)).toBe(true);
    });

    it("does not count stopped schedules against their owner, whose other tasks then never ran", async () => {
        for (let index = 0; index < MAX_RECURRENCES_PER_USER_PER_SWEEP; index += 1) {
            await insertTask({ cronExpression: "0 9 * * *", recurring: true, status: "failed", title: `Stopped ${String(index)}` });
        }

        const due = await insertTask({ cronExpression: "0 9 * * *", nextRunAt: 1000, recurring: true, status: "done" });

        await runInternal(checkDueTasks, {});

        expect(roundJobs().map((job) => job.args.taskId)).toStrictEqual([due]);
    });
});

describe("a recurring task whose rounds are refused at their start", () => {
    const START = Date.UTC(2026, 0, 5, 8, 0);
    const DAY = 24 * 60 * 60_000;
    const daily = { cronExpression: "0 9 * * *", nextRunAt: START + 60 * 60_000, recurring: true };

    beforeEach(() => {
        vi.useFakeTimers({ now: START, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** Serves the slot of day `day` (from 1) as the sweep and the queue do; returns whether the round started. */
    const serveSlot = async (taskId: string, day: number): Promise<boolean> => {
        vi.setSystemTime(START + day * DAY);
        await runInternal(checkDueTasks, {});

        const task = await getTask(taskId);

        if (task.status !== "queued") {
            return false;
        }

        return (await runInternal(claimRound, { cycle: task.activeCycle, origin: "schedule", round: 0, taskId })) !== null;
    };

    const spendDailyRuns = async (): Promise<void> => {
        for (let index = 0; index < 10; index += 1) {
            const cycle = `spent-${crypto.randomUUID()}`;

            await claim(await insertTask({ activeCycle: cycle, status: "queued" }), 0, cycle);
        }
    };

    const runsOf = async (taskId: string): Promise<{ error?: string; origin: string; status: string }[]> =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("taskRuns").collect();

            return rows
                .filter((row: any) => row.taskId === taskId)
                .map(({ error, origin, status }: any) => {
                    return { error, origin, status };
                });
        });

    it("records and tells the cause once, and pauses the schedule at the third slot until they turn it back on", async () => {
        const taskId = await insertTask({ ...daily, model: "not-a-registry-model" });

        await serveSlot(taskId, 1);
        await serveSlot(taskId, 2);

        const refused = { error: expect.stringMatching(MODEL_GONE_RE), origin: "schedule", status: "error" };

        expect(await runsOf(taskId)).toStrictEqual([refused]);
        expect(await inbox()).toHaveLength(1);
        expect(await getTask(taskId)).toHaveProperty("nextRunAt");

        await serveSlot(taskId, 3);

        const paused = await getTask(taskId);

        expect(paused).toMatchObject({ schedulePaused: { at: START + 3 * DAY, reason: expect.stringMatching(MODEL_GONE_RE) }, status: "failed" });
        expect(paused).not.toHaveProperty("nextRunAt");
        expect(await inbox()).toHaveLength(2);

        // Nothing more comes of it: no slot, no row, and no notice that it is stuck.
        for (const day of [4, 6, 12]) {
            await serveSlot(taskId, day);
        }

        expect(await runsOf(taskId)).toHaveLength(1);
        expect(await inbox()).toHaveLength(2);
    });

    it("leaves a paused task that was still watched as stuck alone", async () => {
        const taskId = await insertTask({ ...daily, nextRunAt: undefined, schedulePaused: { at: 1, reason: "x" }, status: "failed", stuckCheckAt: START });

        await serveSlot(taskId, 3);

        expect(await getTask(taskId)).not.toHaveProperty("stuckCheckAt");
        expect(await inbox()).toStrictEqual([]);
    });

    it("pauses after three runs in a row that failed for a reason only the owner can cure, started ones included", async () => {
        const taskId = await insertTask(daily);

        // The second run fails for a reason that passes: it neither counts nor starts the count again.
        for (const [day, outcome] of [
            [1, { counts: "user-fixable", error: "Plan needed.", kind: "error" }],
            [2, { error: "Timeout.", kind: "error" }],
            [3, { counts: "user-fixable", error: "Plan needed.", kind: "error" }],
            [4, { counts: "user-fixable", error: "Plan needed.", kind: "error" }],
        ] as const) {
            expect(await serveSlot(taskId, day)).toBe(true);

            const runId = await harness.run(async (ctx: any) => {
                const rows = await ctx.db.query("taskRuns").collect();

                return rows.find((row: any) => row.status === "running")._id;
            });

            await complete({ outcome, runId });
        }

        expect(await getTask(taskId)).toMatchObject({ schedulePaused: { reason: "Plan needed." }, status: "failed" });
        expect(await noticeBodies()).toStrictEqual(["Plan needed.", "Timeout.", "Plan needed.", expect.stringMatching(PAUSED_RE)]);
    });

    it("never pauses for a spent daily limit, and says so once until a run starts again", async () => {
        const taskId = await insertTask({ ...daily, title: "Digest" });

        for (const day of [1, 2, 3, 4]) {
            vi.setSystemTime(START + day * DAY);
            await spendDailyRuns();
            expect(await serveSlot(taskId, day)).toBe(false);
        }

        expect(await getTask(taskId)).toMatchObject({ lastError: DAILY_LIMIT_SCHEDULE_MESSAGE, nextRunAt: expect.any(Number) });
        expect(await runsOf(taskId)).toHaveLength(1);

        const notices = await inbox();

        expect(notices.filter((notice) => notice.title === "Digest")).toHaveLength(1);

        expect(await serveSlot(taskId, 5)).toBe(true);
        expect(await getTask(taskId)).not.toHaveProperty("runStreak");
    });

    it("lets a suspended owner's slots pass, and ends a round that was already queued without a failure", async () => {
        suspended.add(USER);

        const taskId = await insertTask(daily);

        expect(await serveSlot(taskId, 1)).toBe(false);
        expect(await getTask(taskId)).toMatchObject({ lastSkipReason: "account_closed", nextRunAt: expect.any(Number), status: "todo" });

        const queued = await insertTask({ ...daily, activeCycle: "c1", status: "queued" });

        expect(await claim(queued, 0)).toBeNull();
        expect(await getTask(queued)).toMatchObject({ nextRunAt: daily.nextRunAt, status: "todo" });
        expect(await runsOf(queued)).toStrictEqual([]);
        expect(await inbox()).toStrictEqual([]);
    });

    it("leaves word for a suspended owner's return of a task that does not repeat and came due", async () => {
        suspended.add(USER);

        const taskId = await insertTask({ activeCycle: "c1", status: "queued" });

        expect(await claim(taskId, 0)).toBeNull();
        expect(await getTask(taskId)).toMatchObject({ status: "todo" });
        expect(await noticeBodies()).toStrictEqual([CLOSED_WHEN_DUE_MESSAGE]);
    });

    it.each([
        ["schedule", 0, "schedule"],
        ["manual", 0, "manual"],
        ["schedule", 1, "repair"],
    ] as const)("queues a round that waited out a pause again as what it was (%s, after %i rounds: %s)", async (cycleOrigin, rounds, origin) => {
        const taskId = await insertTask({ activeCycle: "c1", cycleOrigin, status: rounds === 0 ? "queued" : "running" });

        await harness.run(async (ctx: any) => {
            if (rounds > 0) {
                await ctx.db.insert("taskRuns", { cycle: "c1", origin: cycleOrigin, round: 0, startedAt: 1, status: "failed", taskId, userId: USER });
            }

            await releaseHeldTasks(ctx, USER);
        });

        expect(roundJobs().at(-1)?.args).toMatchObject({ origin, round: rounds, taskId });
    });

    it("counts nothing and sends nothing for a run the person started", async () => {
        const taskId = await insertTask({ ...daily, activeCycle: "c1", model: "not-a-registry-model", status: "queued" });

        await claim(taskId, 0);

        expect(await getTask(taskId)).toMatchObject({ runStreak: { count: 0, logged: ["model"] } });
        expect(await inbox()).toStrictEqual([]);
        expect(await runsOf(taskId)).toMatchObject([{ origin: "manual", status: "error" }]);
    });
});
