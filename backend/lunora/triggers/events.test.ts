/**
 * The event scheduler against the real schema: a baseline is recorded without a run, a change starts exactly one,
 * a duplicate tick or a replayed check starts none, a one-shot disarms, a page keeps watching after a cooldown and
 * a streak of failed checks pauses the watcher and tells its owner.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { HttpError } from "../lib/fetch-timeout";
import schema from "../schema";
import { createExecution, recordFilteredExecution, setTriggerEnabledInternal, switchOffConsumedMoment, updateExecution } from "./functions";
import {
    EVENT_CHECK_LEASE_MS,
    EVENT_FIRE_CLAIM_TTL_MS,
    EVENT_PENDING_RUN_HORIZON_MS,
    EVENT_RUN_MAX_ATTEMPTS,
    dispatchDueEventTriggers,
    isEventRunOutstanding,
    latestThreadReply,
    performEventCheck,
    performEventRun,
    recordEventCheck,
    queueEventRun,
    runEventCheck,
} from "./events";
import { EventCheckError } from "./event-sources/check-failure";
import { CONNECTOR_HOLD_TTL_MS, CONNECTOR_RUN_GRACE_MS } from "./event-sources/connector";
import type { EventCheckContext } from "./event-sources/types";
import { MAX_ACTIVE_EVENT_WATCHERS } from "./event-sources/types";
import { assertWatcherCapacity } from "./events";
import { TRIGGER_PAUSE_AFTER_FAILURES } from "./failure-streak";

const { enqueueJob, mailbox, noteShardDue, registry } = vi.hoisted(() => {
    return {
        enqueueJob: vi.fn(async (..._arguments: unknown[]) => undefined),
        mailbox: { read: vi.fn(async (..._arguments: unknown[]): Promise<unknown[]> => []) },
        noteShardDue: vi.fn(async () => undefined),
        registry: new Map<string, unknown>(),
    };
});

// `performEventCheck` reaches `recordEventCheck` through `ctx.runMutation(internal.…)`.
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "triggers_events", await import("./events"));
    // Only the read the check action makes: the rest of the module stays a plain reference, as the other tests here use it.
    const { getTriggerInternal } = await import("./functions");

    registerModule(registry, "triggers_functions", { getTriggerInternal });
});

// The inbox read talks to a provider; the check around it (the row it reads, what it records) is what these tests run.
vi.mock("../connectors/gmail-feed", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../connectors/gmail-feed")>()), readGmailInbox: mailbox.read };
});

vi.mock("../lib/job-queue", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/job-queue")>()), enqueueJob };
});

vi.mock("../lib/shard-housekeeping", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-housekeeping")>()), noteShardDue };
});

const NOW = 1_800_000_000_000;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/u;
const USER = "user-a";
const PAGE = { cooldownMinutes: 60, intervalMinutes: 15, kind: "page", url: "https://example.com/news" } as const;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const insertWatcher = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                enabled: true,
                eventSource: PAGE,
                eventState: {},
                model: "m",
                name: "Watcher",
                nextTriggerAt: NOW,
                triggerCount: 0,
                type: "event",
                updatedAt: 1,
                userId: USER,
                ...overrides,
            }),
    );

const nextCheckOf = (trigger: { nextTriggerAt: number }): number => trigger.nextTriggerAt;

const readTrigger = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("triggers", id));

const stateOf = async (id: string): Promise<any> => {
    const row = await readTrigger(id);

    return row.eventState;
};

/** The runs a check scheduled for its firings: they are sent to the queue only after the claiming mutation committed. */
const scheduledRuns = (): any[] =>
    harness.scheduler
        .list()
        .filter((job) => "firing" in job.args)
        .map((job) => job.args);

/** One check as the action performs it, with the page the fake network serves. */
const check = async (triggerId: string, html: string, now = NOW): Promise<void> => {
    const trigger = await readTrigger(triggerId);
    const checkContext: EventCheckContext = {
        fetchPage: async () => {
            // "FAIL": the address answers 404, which only its owner can fix. The others heal on their own.
            if (html === "FAIL") {
                throw new HttpError("The page could not be read", 404, "Not Found");
            }

            if (html === "FAIL503") {
                throw new HttpError("The page could not be read", 503, "Service Unavailable");
            }

            if (html === "TIMEOUT") {
                throw new Error("Request timeout after 15000ms");
            }

            return { text: html, truncated: false };
        },
        holdLive: async () => false,
        now,
        readInbox: async () => {
            throw new Error("not used");
        },
        scanThread: async () => {
            throw new Error("not used");
        },
    };

    await harness.run(async (ctx: any) => await performEventCheck(ctx, trigger, checkContext));
};

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    enqueueJob.mockClear();
    noteShardDue.mockClear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("a page watcher", () => {
    it("records a baseline on the first check and starts no run", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");

        expect(enqueueJob).not.toHaveBeenCalled();
        const row = await readTrigger(id);

        expect(row.eventState.hash).toMatch(HEX_SHA256_RE);
        // A phrase-less watcher has no `matched`: a patch refuses a nested `undefined`.
        expect(Object.hasOwn(row.eventState, "matched")).toBe(false);
    });

    it("starts exactly one run when the page changes, and none while it stays the same", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v1</p>");

        expect(enqueueJob).not.toHaveBeenCalled();

        await check(id, "<p>v2</p>");

        expect(enqueueJob).not.toHaveBeenCalled();
        expect(scheduledRuns()).toEqual([
            { firing: NOW, payload: expect.stringContaining("The page changed: https://example.com/news"), triggerId: id, userId: USER },
        ]);

        await check(id, "<p>v2</p>");

        expect(scheduledRuns()).toHaveLength(1);
    });

    it("keeps watching after a fire, once the cooldown has passed", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v2</p>");

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
        expect(row.eventState.firedAt).toBe(NOW);
        expect(row.nextTriggerAt).toBe(NOW + 60 * 60_000);
        expect(noteShardDue).toHaveBeenLastCalledWith(expect.anything(), NOW + 60 * 60_000, USER);
    });

    it("starts no second run when a duplicate check saw the same change", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");

        const trigger = await readTrigger(id);
        const record = async (): Promise<{ fired: boolean }> =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(recordEventCheck, {
                        fire: { key: "page:abc", summary: "The page changed: x" },
                        read: { checkedAt: trigger.eventState.checkedAt, source: PAGE },
                        state: { ...trigger.eventState, hash: "abc" },
                        triggerId: id,
                    }),
            );

        expect(await record()).toEqual({ fired: true });
        expect(await record()).toEqual({ fired: false });
        expect(scheduledRuns()).toHaveLength(1);
    });

    it("lets the same occurrence fire again once the claim has expired", async () => {
        const id = await insertWatcher();
        const record = async (): Promise<{ fired: boolean }> => {
            const { eventState } = await readTrigger(id);

            return await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(recordEventCheck, {
                        fire: { key: "page:abc", summary: "x" },
                        read: { checkedAt: eventState.checkedAt, source: PAGE },
                        state: {},
                        triggerId: id,
                    }),
            );
        };

        const first = await record();

        expect(first.fired).toBe(true);

        vi.setSystemTime(NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        const again = await record();

        expect(again.fired).toBe(true);
    });

    it("drops the answer of a check that finished after the watcher was switched off", async () => {
        const id = await insertWatcher();

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", id, { enabled: false }));
        await harness.run(
            async (ctx: any) => await ctx.runMutation(recordEventCheck, { fire: { key: "k", summary: "x" }, read: { source: PAGE }, state: {}, triggerId: id }),
        );

        expect(enqueueJob).not.toHaveBeenCalled();
    });
});

describe("a time watcher", () => {
    const AT = NOW + 1000;

    it("fires once at its moment and is disarmed, not switched off", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        await check(id, "", AT - 1);

        expect(enqueueJob).not.toHaveBeenCalled();
        // Dispatched early: it looks again at its moment, but never sooner than a minute from now.
        const early = await readTrigger(id);

        expect(early.nextTriggerAt).toBe(NOW + 60_000);

        vi.setSystemTime(AT);
        await check(id, "", AT);
        await check(id, "", AT);

        const row = await readTrigger(id);

        expect(scheduledRuns()).toHaveLength(1);
        expect(scheduledRuns()[0]).toMatchObject({ firing: AT, payload: expect.stringContaining("The time has come") });
        expect(row.enabled).toBe(true);
        expect(row.nextTriggerAt).toBeUndefined();
    });

    it("switches itself off when the run it started settles, and not before", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        vi.setSystemTime(AT);
        await check(id, "", AT);

        const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: AT, triggerId: id }));

        const beforeSettle = await readTrigger(id);

        expect(beforeSettle.enabled).toBe(true);

        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, status: "completed" }));

        const afterSettle = await readTrigger(id);

        expect(afterSettle.enabled).toBe(false);
    });

    it("switches itself off when a quiet-run skip consumes its firing", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        vi.setSystemTime(AT);
        await check(id, "", AT);
        await harness.run(async (ctx: any) => await ctx.runMutation(recordFilteredExecution, { firing: AT, reason: "Nothing to report", triggerId: id }));

        const row = await readTrigger(id);

        expect(row.enabled).toBe(false);
    });

    it("switches itself off when its run could not even start, and only once it has fired", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { triggerId: id }));

        const early = await readTrigger(id);

        expect(early.enabled).toBe(true);

        vi.setSystemTime(AT);
        await check(id, "", AT);
        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { firing: AT, triggerId: id }));

        const fired = await readTrigger(id);

        expect(fired.enabled).toBe(false);
    });

    it("is not switched off by a filtered row before it has fired", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        await harness.run(async (ctx: any) => await ctx.runMutation(recordFilteredExecution, { reason: "Nothing to report", triggerId: id }));

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
    });

    it("is not switched off by a test run before it has fired", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });
        const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { triggerId: id }));

        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, status: "completed" }));

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
    });

    it("is not switched off by a manual run that settles after it has fired", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        vi.setSystemTime(AT);
        await check(id, "", AT);

        // "Run now" carries no firing, so it must not consume the one that is still on its way.
        const manual = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { triggerId: id }));

        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId: manual, status: "completed" }));
        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { triggerId: id }));

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
    });

    it("is not switched off by the run of an earlier firing after it was armed for a new moment", async () => {
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        vi.setSystemTime(AT);
        await check(id, "", AT);

        const oldRun = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: AT, triggerId: id }));

        // The owner re-arms it for a new moment while the first run is still in flight; that moment fires too.
        const next = AT + 120_000;

        await harness.run(
            async (ctx: any) =>
                await ctx.db.patch("triggers", id, { enabled: true, eventSource: { at: next, kind: "time" }, eventState: {}, nextTriggerAt: next }),
        );
        vi.setSystemTime(next);
        await check(id, "", next);
        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId: oldRun, status: "completed" }));
        await harness.run(async (ctx: any) => await ctx.runMutation(recordFilteredExecution, { firing: AT, reason: "Nothing to report", triggerId: id }));
        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { firing: AT, triggerId: id }));

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
    });
});

describe("a time watcher that has already fired", () => {
    it("claims no second firing when a stray check reaches it after the claim expired", async () => {
        const AT = NOW + 1000;
        const id = await insertWatcher({ eventSource: { at: AT, kind: "time" }, nextTriggerAt: AT });

        vi.setSystemTime(AT);
        await check(id, "", AT);

        const later = AT + EVENT_FIRE_CLAIM_TTL_MS + 1;

        vi.setSystemTime(later);
        await check(id, "", later);

        expect(scheduledRuns()).toHaveLength(1);
        const row = await readTrigger(id);

        expect(row.eventState.firedAt).toBe(AT);
    });
});

describe("handing a firing to the queue", () => {
    it("schedules the send from the claiming mutation, so a mutation that does not commit sends nothing", async () => {
        const id = await insertWatcher();
        const record = async (): Promise<unknown> =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(recordEventCheck, {
                        fire: { key: "k", summary: "x" },
                        read: { source: PAGE },
                        state: {},
                        triggerId: id,
                    }),
            );

        await record();

        expect(enqueueJob).not.toHaveBeenCalled();
        expect(scheduledRuns()).toHaveLength(1);
    });

    it("enqueues under an id taken from the firing, so a repeated send is one run", async () => {
        const id = await insertWatcher();
        const args = { firing: NOW, payload: "x", triggerId: id, userId: USER };

        await queueEventRun(args as never);
        await queueEventRun(args as never);

        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(enqueueJob.mock.calls[0]?.[1]).toEqual({ firing: NOW, payload: "x", triggerId: id });
        expect(enqueueJob.mock.calls[0]?.[2]).toMatchObject({ once: { jobId: `event:${id}:${NOW}`, userId: USER }, shardKey: USER });
        expect(enqueueJob.mock.calls[1]?.[2]).toEqual(enqueueJob.mock.calls[0]?.[2]);
    });
});

describe("a queued run whose delivery dies", () => {
    it("names the switch-off of its own firing as the compensation, and that switches a consumed moment off", async () => {
        const id = await insertWatcher({ eventSource: { at: NOW + 1000, kind: "time" }, nextTriggerAt: NOW + 1000 });

        vi.setSystemTime(NOW + 1000);
        await check(id, "", NOW + 1000);

        const [args] = scheduledRuns();

        await queueEventRun(args);

        const { onLapse } = (enqueueJob.mock.calls[0]?.[2] as { once: { onLapse: { args: Record<string, unknown>; ref: { __lunoraRef: string } } } }).once;

        expect(onLapse.args).toEqual({ firing: NOW + 1000, triggerId: id });
        expect(onLapse.ref.__lunoraRef).toContain("switchOffConsumedMoment");

        // `reapLapsedClaims` runs the target with its onLapse args plus the claim key.
        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { ...onLapse.args, claimKey: `event:${id}:${NOW + 1000}` }));

        expect(await readTrigger(id)).toMatchObject({ enabled: false });
    });
});

describe("a send that fails", () => {
    const fireMoment = async (): Promise<{ args: any; id: string }> => {
        const id = await insertWatcher({ eventSource: { at: NOW + 1000, kind: "time" }, nextTriggerAt: NOW + 1000 });

        vi.setSystemTime(NOW + 1000);
        await check(id, "", NOW + 1000);

        return { args: scheduledRuns()[0], id };
    };
    const send = async (args: unknown): Promise<void> => await harness.run(async (ctx: any) => await performEventRun(ctx, args as never));

    it("is repeated under the same job id, so a second send is one run", async () => {
        const { args, id } = await fireMoment();

        enqueueJob.mockRejectedValueOnce(new Error("queue unavailable"));
        await expect(queueEventRun(args)).rejects.toThrow("queue unavailable");
        await queueEventRun(args);

        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(await readTrigger(id)).toMatchObject({ enabled: true, eventState: { firedAt: NOW + 1000 } });
    });

    it("keeps the firing pending until the queue has accepted it, then forgets it", async () => {
        const { args, id } = await fireMoment();

        const pending = await readTrigger(id);

        expect(pending.eventState.pendingRun).toEqual({ firing: NOW + 1000, payload: args.payload });

        await send(args);

        const sent = await readTrigger(id);

        expect(enqueueJob).toHaveBeenCalledTimes(1);
        expect(Object.hasOwn(sent.eventState, "pendingRun")).toBe(false);
    });

    it("schedules another attempt instead of losing the firing when the queue refuses", async () => {
        const { args, id } = await fireMoment();
        const before = harness.scheduler.list().length;

        enqueueJob.mockRejectedValueOnce(new Error("queue unavailable"));
        await send(args);

        const retries = harness.scheduler.list().slice(before);

        expect(retries).toHaveLength(1);
        expect(retries[0]!.args).toMatchObject({ attempt: 1, firing: NOW + 1000, triggerId: id });
        expect(await readTrigger(id)).toMatchObject({ enabled: true, eventState: { pendingRun: { firing: NOW + 1000 } } });

        await send(retries[0]!.args);

        const settled = await readTrigger(id);

        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(settled.eventState.pendingRun).toBeUndefined();
    });

    it("gives up after the last attempt: the moment is switched off and the owner told", async () => {
        const { args, id } = await fireMoment();

        enqueueJob.mockRejectedValue(new Error("queue unavailable"));
        await send({ ...args, attempt: EVENT_RUN_MAX_ATTEMPTS - 1 });
        enqueueJob.mockReset();

        const row = await readTrigger(id);

        expect(row.enabled).toBe(false);
        expect(row.lastError).toContain("could not be queued");
        expect(row.eventState.pendingRun).toBeUndefined();
    });

    it("sends nothing for a firing that is no longer pending (already sent, or the watcher was re-armed)", async () => {
        const { args, id } = await fireMoment();

        await send(args);
        await send(args);

        expect(enqueueJob).toHaveBeenCalledTimes(1);

        const again = await fireMoment();

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", again.id, { eventState: { armedAt: NOW } }));
        enqueueJob.mockClear();
        await send(again.args);

        expect(enqueueJob).not.toHaveBeenCalled();
        expect(id).not.toBe(again.id);
    });
});

describe("an occurrence that fires while an earlier one is still waiting for the queue", () => {
    const MINUTE = 60_000;
    const changeAt = async (id: string, html: string, now: number): Promise<void> => {
        vi.setSystemTime(now);
        await check(id, html, now);
    };

    it("keeps the earlier run being retried and folds the newer occurrence into it, instead of replacing it", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v2</p>");

        const [first] = scheduledRuns();
        const before = harness.scheduler.list().length;

        // The queue refuses the send, so the firing stays pending and a retry is scheduled.
        enqueueJob.mockRejectedValueOnce(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, first));

        const [retry] = harness.scheduler.list().slice(before);

        expect(retry!.args).toMatchObject({ attempt: 1, firing: NOW });

        // The outage outlasts the cooldown (60 min): the page changes again.
        await changeAt(id, "<p>v3</p>", NOW + 61 * MINUTE);

        const row = await readTrigger(id);

        expect(row.eventState.pendingRun).toMatchObject({ coalesced: 1, firing: NOW, payload: first.payload });
        expect(row.eventState.firedAt).toBe(NOW + 61 * MINUTE);
        expect(scheduledRuns().filter((args) => args.firing === NOW + 61 * MINUTE)).toHaveLength(0);

        // The retry of the earlier firing still matches, and the queue takes it once.
        await harness.run(async (ctx: any) => await performEventRun(ctx, retry!.args as unknown as Parameters<typeof performEventRun>[1]));

        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(enqueueJob.mock.calls[1]?.[2]).toMatchObject({ once: { jobId: `event:${id}:${NOW}` } });

        const settled = await readTrigger(id);

        expect(Object.hasOwn(settled.eventState, "pendingRun")).toBe(false);
    });

    it("lets go of the text of a pending run past the horizon at a check that fires nothing, keeps its firing, and keeps one a retry can still settle", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v2</p>");

        const [first] = scheduledRuns();

        // Within the horizon the same page changes nothing and the pending run stays.
        await changeAt(id, "<p>v2</p>", NOW + EVENT_PENDING_RUN_HORIZON_MS - MINUTE);

        const within = await readTrigger(id);

        expect(within.eventState.pendingRun).toMatchObject({ firing: NOW });

        // Past it, the settlement was lost: the text it holds does not stay on the idle watcher, but the firing does, so a job the
        // scheduler delivers late still finds it pending.
        await changeAt(id, "<p>v2</p>", NOW + EVENT_PENDING_RUN_HORIZON_MS + MINUTE);

        const past = await readTrigger(id);

        expect(past.eventState.pendingRun).toEqual({ firing: NOW, payload: "" });

        await harness.run(async (ctx: any) => await performEventRun(ctx, first));

        expect(enqueueJob).toHaveBeenCalledTimes(1);
    });

    it("retries a late job's refused send with the text that job was given, not the copy a later check blanked", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v2</p>");

        const [first] = scheduledRuns();

        await changeAt(id, "<p>v2</p>", NOW + EVENT_PENDING_RUN_HORIZON_MS + MINUTE);

        const blanked = await readTrigger(id);

        expect(blanked.eventState.pendingRun).toEqual({ firing: NOW, payload: "" });

        const before = harness.scheduler.list().length;

        enqueueJob.mockRejectedValueOnce(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, first));

        const [retry] = harness.scheduler.list().slice(before);

        expect(first.payload).not.toBe("");
        expect(retry!.args).toMatchObject({ attempt: 1, firing: NOW, payload: first.payload });
    });

    it("replaces a pending run that is past the horizon, which no retry can still be settling", async () => {
        const id = await insertWatcher();

        await check(id, "<p>v1</p>");
        await check(id, "<p>v2</p>");

        const [first] = scheduledRuns();

        await changeAt(id, "<p>v3</p>", NOW + EVENT_PENDING_RUN_HORIZON_MS + MINUTE);

        const row = await readTrigger(id);

        expect(row.eventState.pendingRun).toMatchObject({ firing: NOW + EVENT_PENDING_RUN_HORIZON_MS + MINUTE });
        expect(row.eventState.pendingRun.coalesced).toBeUndefined();
        expect(scheduledRuns()).toHaveLength(2);

        await harness.run(async (ctx: any) => await performEventRun(ctx, first));

        expect(enqueueJob).not.toHaveBeenCalled();
    });
});

describe("re-arming a watcher", () => {
    it("drops the answer of a check that started before it was switched off and on again", async () => {
        const id = await insertWatcher();
        const stale = await readTrigger(id);

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: false, triggerId: id }));
        vi.setSystemTime(NOW + 1000);
        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId: id }));

        const checkContext: EventCheckContext = {
            fetchPage: async () => {
                return { text: "<p>old look</p>", truncated: false };
            },
            holdLive: async () => false,
            now: NOW,
            readInbox: async () => [],
            scanThread: async () => {
                return {};
            },
        };

        await harness.run(async (ctx: any) => await performEventCheck(ctx, stale, checkContext));

        const row = await readTrigger(id);

        expect(row.eventState.hash).toBeUndefined();
        expect(row.eventState.checkedAt).toBeUndefined();
    });
});

describe("a check that finishes after the watcher was edited", () => {
    it("is dropped, so the old page never becomes the new page's baseline", async () => {
        const id = await insertWatcher();
        const stale = await readTrigger(id);

        // The owner points the watcher at another page while the check of the first one is in flight.
        await harness.run(
            async (ctx: any) => await ctx.db.patch("triggers", id, { eventSource: { ...PAGE, url: "https://example.com/other" }, eventState: {} }),
        );

        const checkContext: EventCheckContext = {
            fetchPage: async () => {
                return { text: "<p>old page</p>", truncated: false };
            },
            holdLive: async () => false,
            now: NOW,
            readInbox: async () => [],
            scanThread: async () => {
                return {};
            },
        };

        await harness.run(async (ctx: any) => await performEventCheck(ctx, stale, checkContext));

        expect(await readTrigger(id)).toMatchObject({ eventSource: { url: "https://example.com/other" }, eventState: {} });
        expect(enqueueJob).not.toHaveBeenCalled();
    });

    it("is dropped when another check finished first", async () => {
        const id = await insertWatcher();
        const stale = await readTrigger(id);

        await check(id, "<p>v1</p>");

        const checkContext: EventCheckContext = {
            fetchPage: async () => {
                return { text: "<p>v2</p>", truncated: false };
            },
            holdLive: async () => false,
            now: NOW,
            readInbox: async () => [],
            scanThread: async () => {
                return {};
            },
        };

        await harness.run(async (ctx: any) => await performEventCheck(ctx, stale, checkContext));

        const row = await readTrigger(id);

        expect(row.eventState.checkFailures).toBeUndefined();
        expect(enqueueJob).not.toHaveBeenCalled();
    });
});

describe("failed checks", () => {
    it("pauses the watcher on the Nth failure in a row and tells its owner, once", async () => {
        const id = await insertWatcher();

        for (let index = 1; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await check(id, "FAIL");
        }

        expect(await readTrigger(id)).toMatchObject({
            enabled: true,
            eventState: { checkFailures: TRIGGER_PAUSE_AFTER_FAILURES - 1 },
            lastError: "The page could not be read: 404 Not Found",
        });
        expect(await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect())).toHaveLength(0);

        await check(id, "FAIL");

        const row = await readTrigger(id);
        const notices = await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

        expect(row.enabled).toBe(false);
        expect(row.nextTriggerAt).toBeUndefined();
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ outcome: "failure", title: "Watcher", type: "trigger", userId: USER });
        expect(notices[0].body).toContain("404");
    });

    it("never pauses the watcher for an outage, a timeout or a network error, and waits longer after each", async () => {
        const id = await insertWatcher();
        const waits: number[] = [];

        for (const failure of ["FAIL503", "TIMEOUT", "FAIL503", "TIMEOUT", "FAIL503"]) {
            await check(id, failure);
            const waiting = await readTrigger(id);

            waits.push(waiting.nextTriggerAt - NOW);
        }

        const row = await readTrigger(id);

        expect(row.enabled).toBe(true);
        expect(row.eventState.checkFailures).toBeUndefined();
        expect(row.lastError).toBeDefined();
        expect(waits[0]).toBe(PAGE.intervalMinutes * 60_000);
        expect(waits.slice(1).every((wait, index) => wait > waits[index]!)).toBe(true);
        expect(await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect())).toHaveLength(0);
    });

    it("keeps the cause-fixable streak across an outage in between", async () => {
        const id = await insertWatcher();

        await check(id, "FAIL");
        await check(id, "FAIL503");
        await check(id, "FAIL");

        const stillOn = await readTrigger(id);

        expect(stillOn.enabled).toBe(true);

        await check(id, "FAIL");

        const paused = await readTrigger(id);

        expect(paused.enabled).toBe(false);
    });

    it("forgets the outages, and the error, after a check that works", async () => {
        const id = await insertWatcher();

        await check(id, "FAIL503");
        await check(id, "FAIL503");
        await check(id, "<p>ok</p>");

        const row = await readTrigger(id);

        expect(row.lastError).toBeUndefined();
        expect(row.eventState.checkRetries).toBeUndefined();
        expect(row.nextTriggerAt - NOW).toBe(PAGE.intervalMinutes * 60_000);
    });

    it("starts the streak over after a check that works", async () => {
        const id = await insertWatcher();

        await check(id, "FAIL");
        await check(id, "FAIL");
        await check(id, "<p>ok</p>");

        const row = await readTrigger(id);

        expect(row.eventState.checkFailures).toBeUndefined();
        expect(row.lastError).toBeUndefined();

        await check(id, "FAIL");

        const stillOn = await readTrigger(id);

        expect(stillOn.enabled).toBe(true);
    });
});

describe("dispatching due watchers", () => {
    const insertUser = async (overrides: Record<string, unknown> = {}): Promise<void> => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: USER, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1, ...overrides },
                    { allowExplicitId: true },
                ),
        );
    };
    const insertBot = async (overrides: Record<string, unknown> = {}): Promise<string> =>
        String(
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("bots", {
                        computerEnabled: false,
                        createdAt: 1,
                        instructions: "",
                        model: "m",
                        name: "Bot",
                        updatedAt: 1,
                        userId: USER,
                        ...overrides,
                    }),
            ),
        );
    const dispatch = async (): Promise<{ dispatched: number }> => await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));

    it("leases a due watcher, so a duplicate tick schedules its check once", async () => {
        const id = await insertWatcher();

        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));
        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));

        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ triggerId: id }]);
        const row = await readTrigger(id);

        expect(row.nextTriggerAt).toBe(NOW + EVENT_CHECK_LEASE_MS);
    });

    it("leaves a watcher that is not due, a disabled one and a schedule alone", async () => {
        await insertWatcher({ nextTriggerAt: NOW + 60_000 });
        await insertWatcher({ enabled: false });
        await insertWatcher({ cronExpression: "0 9 * * *", eventSource: undefined, type: "schedule" });

        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));

        expect(harness.scheduler.list()).toEqual([]);
    });

    it("does not check for a suspended owner, and leaves the watcher on with its baseline", async () => {
        const id = await insertWatcher({ eventState: { checkedAt: NOW - 60_000 } });
        const secondId = await insertWatcher({ eventState: { checkedAt: NOW - 60_000 } });

        await insertUser({ banned: true });
        await dispatch();

        expect(harness.scheduler.list()).toEqual([]);

        for (const watcherId of [id, secondId]) {
            expect(await readTrigger(watcherId)).toMatchObject({
                enabled: true,
                eventState: { checkedAt: NOW - 60_000 },
                nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS,
            });
        }
    });

    it("reads account and pause state once for a batch of the same owner's due watchers", async () => {
        await insertUser();
        const botId = await insertBot();
        const ids: string[] = [];

        for (let index = 0; index < 5; index += 1) {
            ids.push(await insertWatcher({ botId, name: `Watcher ${String(index)}` }));
        }

        await warmGlobalDb(harness);
        const { cost, result } = await measureDb(async () => await dispatch());

        expect(result).toEqual({ dispatched: 5 });
        // One account closure read and one preferences read for all five watchers.
        expect(cost.global).toBe(2);
        expect(cost.byTable.user).toBe(1);
        expect(cost.byTable.scimUsers).toBe(1);
        expect(cost.byTable.aiUserPreferences).toBe(1);
        // The bot row once, plus one scheduler lookup for each of the five scheduled checks.
        expect(cost.byTable["(get probe)"]).toBe(6);

        const checks = harness.scheduler.list().filter((job) => job.args.triggerId !== undefined);

        expect(checks).toHaveLength(5);

        for (const id of ids) {
            expect(checks.filter((job) => job.args.triggerId === id)).toHaveLength(1);
            expect(await readTrigger(id)).toMatchObject({ eventState: { leasedAt: NOW }, nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS });
        }
    });

    it("skips only the watcher of a paused bot, not another bot of the same owner", async () => {
        await insertUser();
        const pausedBotId = await insertBot({ name: "Paused", pausedAt: 1 });
        const runningBotId = await insertBot({ name: "Running" });
        const pausedId = await insertWatcher({ botId: pausedBotId });
        const runningId = await insertWatcher({ botId: runningBotId });

        await warmGlobalDb(harness);
        const { cost, result } = await measureDb(async () => await dispatch());

        expect(result).toEqual({ dispatched: 1 });
        expect(cost.byTable.aiUserPreferences).toBe(1);
        expect(cost.global).toBe(2);
        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ triggerId: runningId }]);

        const paused = await readTrigger(pausedId);

        expect(paused).toMatchObject({ nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS });
        expect(paused.eventState.leasedAt).toBeUndefined();
        expect(await readTrigger(runningId)).toMatchObject({ eventState: { leasedAt: NOW }, nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS });
    });

    it("re-reads suspension and pause on a fresh dispatch instead of keeping another dispatch's answer", async () => {
        await insertUser();
        const botId = await insertBot();
        const id = await insertWatcher({ botId });

        expect(await dispatch()).toEqual({ dispatched: 1 });
        expect(harness.scheduler.list()).toHaveLength(1);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("user", USER, { banned: true });
            await ctx.db.patch("triggers", id, { eventState: {}, nextTriggerAt: NOW });
        });
        expect(await dispatch()).toEqual({ dispatched: 0 });
        expect(harness.scheduler.list()).toHaveLength(1);

        const suspended = await readTrigger(id);

        expect(suspended).toMatchObject({ nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS });
        expect(suspended.eventState.leasedAt).toBeUndefined();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("user", USER, { banned: false });
            await ctx.db.patch("bots", botId, { pausedAt: 1 });
            await ctx.db.patch("triggers", id, { eventState: {}, nextTriggerAt: NOW });
        });
        expect(await dispatch()).toEqual({ dispatched: 0 });
        expect(harness.scheduler.list()).toHaveLength(1);

        const paused = await readTrigger(id);

        expect(paused).toMatchObject({ nextTriggerAt: NOW + EVENT_CHECK_LEASE_MS });
        expect(paused.eventState.leasedAt).toBeUndefined();
    });

    it("does not dispatch a moment that has fired and is waiting for its run, however long that takes", async () => {
        const id = await insertWatcher({
            eventSource: { at: NOW - 600_000, kind: "time" },
            eventState: { checkedAt: NOW - 600_000, firedAt: NOW - 600_000 },
            nextTriggerAt: undefined,
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));

        const row = await readTrigger(id);

        expect(harness.scheduler.list()).toEqual([]);
        expect(row.nextTriggerAt).toBeUndefined();
    });

    it("is not starved by due schedules, and starts at most one batch of checks", async () => {
        for (let index = 0; index < 30; index += 1) {
            await insertWatcher({ cronExpression: "0 9 * * *", eventSource: undefined, nextTriggerAt: NOW - 10_000 - index, type: "schedule" });
        }

        const wanted = await insertWatcher({ nextTriggerAt: NOW - 5000 });

        for (let index = 0; index < 30; index += 1) {
            await insertWatcher({ nextTriggerAt: NOW - 1 });
        }

        const result = await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));
        const checked = harness.scheduler.list().map((job) => job.args.triggerId);

        expect(result.dispatched).toBe(25);
        expect(checked).toHaveLength(25);
        expect(checked).toContain(wanted);
        expect(noteShardDue).toHaveBeenCalledWith(expect.anything(), NOW, USER);
    });

    it("switches off a legacy event row that has no condition", async () => {
        const id = await insertWatcher({ eventSource: undefined });

        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));

        expect(await readTrigger(id)).toMatchObject({ enabled: false });
        expect(harness.scheduler.list()).toEqual([]);
    });
});

describe("a check that never reports back", () => {
    const dispatch = async (now: number): Promise<void> => {
        vi.setSystemTime(now);
        await harness.run(async (ctx: any) => await ctx.runMutation(dispatchDueEventTriggers, {}));
    };

    it("counts a lapsed lease as a failed check and pauses the watcher on the third, telling its owner once", async () => {
        const id = await insertWatcher();
        let now = NOW;

        await dispatch(now);
        expect(harness.scheduler.list()).toHaveLength(1);

        for (let failure = 1; failure < TRIGGER_PAUSE_AFTER_FAILURES; failure += 1) {
            // The check died: the lease lapses and the next dispatch finds it still stamped.
            now += EVENT_CHECK_LEASE_MS + 1;
            await dispatch(now);

            expect(await readTrigger(id)).toMatchObject({ enabled: true, eventState: { checkFailures: failure } });

            now = nextCheckOf(await readTrigger(id));
            await dispatch(now);
        }

        now += EVENT_CHECK_LEASE_MS + 1;
        await dispatch(now);

        const row = await readTrigger(id);
        const notices = await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

        expect(row.enabled).toBe(false);
        expect(row.nextTriggerAt).toBeUndefined();
        expect(row.lastError).toContain("did not finish");
        expect(notices).toHaveLength(1);
    });

    it("counts nothing for a check that reported, however often the watcher is dispatched", async () => {
        const id = await insertWatcher();
        let now = NOW;

        for (let round = 0; round < 4; round += 1) {
            await dispatch(now);
            await check(id, `<p>v${round}</p>`, now);

            const row = await readTrigger(id);

            expect(Object.hasOwn(row.eventState, "leasedAt")).toBe(false);
            expect(Object.hasOwn(row.eventState, "checkFailures")).toBe(false);
            now = row.nextTriggerAt + 1;
        }

        const final = await readTrigger(id);

        expect(final.enabled).toBe(true);
    });
});

describe("the active-watcher cap", () => {
    it("refuses a watcher past the cap, and counts only switched-on event triggers", async () => {
        await insertWatcher({ cronExpression: "0 9 * * *", type: "schedule" });
        await insertWatcher({ enabled: false });

        for (let index = 0; index < MAX_ACTIVE_EVENT_WATCHERS - 1; index += 1) {
            await insertWatcher();
        }

        await expect(harness.run(async (ctx: any) => await assertWatcherCapacity(ctx, USER))).resolves.toBeUndefined();

        await insertWatcher();

        await expect(harness.run(async (ctx: any) => await assertWatcherCapacity(ctx, USER))).rejects.toThrow("switched on at a time");
        await expect(harness.run(async (ctx: any) => await assertWatcherCapacity(ctx, "someone-else"))).resolves.toBeUndefined();
    });
});

describe("the thread scan", () => {
    const insertThread = async (): Promise<string> =>
        await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: USER }));
    const insertRow = async (threadId: string, order: number, role: string, extra: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("messages", {
                    message: { content: [{ text: `${role} ${order}`, type: "text" }], role },
                    order,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    ...extra,
                }),
        );
    const scan = async (threadId: string, after?: { order: number; stepOrder: number }, userId = USER): Promise<any> =>
        await harness.run(async (ctx: any) => await ctx.runQuery(latestThreadReply, { after, now: NOW, threadId, userId }));

    it("takes the tip as the baseline, then reports a reply that landed after it", async () => {
        const threadId = await insertThread();

        await insertRow(threadId, 0, "user", { userId: USER });

        const first = await scan(threadId);

        expect(first).toEqual({ accessible: true, baseline: { order: 0, stepOrder: 0 } });

        await insertRow(threadId, 1, "assistant");

        const second = await scan(threadId, first.baseline);

        expect(second.reply).toMatchObject({ text: "assistant 1" });
        expect(second.baseline).toEqual({ order: 1, stepOrder: 0 });
        const later = await scan(threadId, second.baseline);

        expect(later.reply).toBeUndefined();
    });

    it("takes the newest settled row as the baseline even behind a reply still being written, so older replies never fire", async () => {
        const threadId = await insertThread();
        const rowIds: string[] = [];

        for (let order = 0; order < 25; order += 1) {
            const extra = order % 2 === 0 ? { userId: USER } : {};

            rowIds.push(await insertRow(threadId, order, order % 2 === 0 ? "user" : "assistant", order === 5 ? { status: "pending" } : extra));
        }

        const first = await scan(threadId);

        // `settledBaseline` is for a reader that must still report the unsettled reply (a routine's check first); a watcher ignores it.
        // The first look reads the newest 20 rows and the unsettled one opens that window, so it points just before it.
        expect(first).toEqual({ accessible: true, baseline: { order: 24, stepOrder: 0 }, settledBaseline: { order: 5, stepOrder: -1 } });

        // The reply that was being written settles: it, and every reply before the newest row, was there when the watch began.
        await harness.run(async (ctx: any) => await ctx.db.patch("messages", rowIds[5], { status: "success" }));

        const later = await scan(threadId, first.baseline);

        expect(later.reply).toBeUndefined();

        await insertRow(threadId, 25, "assistant");

        const fresh = await scan(threadId, first.baseline);

        expect(fresh.reply).toMatchObject({ text: "assistant 25" });
    });

    it("sees a reply past the sixtieth row of the order the baseline is in, then the later orders", async () => {
        const threadId = await insertThread();

        await insertRow(threadId, 0, "user", { userId: USER });

        let replyId = "";

        for (let step = 1; step <= 69; step += 1) {
            const id = await insertRow(threadId, 0, "assistant", { stepOrder: step, tool: step !== 65 });

            if (step === 65) {
                replyId = id;
            }
        }

        await insertRow(threadId, 1, "assistant", { stepOrder: 0, tool: true });

        const first = await scan(threadId, { order: 0, stepOrder: 0 });

        expect(first.reply).toBeUndefined();
        expect(first.baseline).toEqual({ order: 0, stepOrder: 60 });

        const second = await scan(threadId, first.baseline);

        expect(second.reply).toMatchObject({ id: replyId });
        expect(second.baseline).toEqual({ order: 1, stepOrder: 0 });
    });

    it("is not blocked by a reply stuck in pending since before the stream timeout", async () => {
        const threadId = await insertThread();

        await insertRow(threadId, 0, "user", { userId: USER });
        await insertRow(threadId, 1, "assistant", { status: "pending" });
        await insertRow(threadId, 2, "assistant");

        const result = await harness.run(
            async (ctx: any) => await ctx.runQuery(latestThreadReply, { after: { order: 0, stepOrder: 0 }, now: NOW + 60 * 60_000, threadId, userId: USER }),
        );

        expect(result.reply).toMatchObject({ text: "assistant 2" });
    });

    it("refuses a thread the watcher cannot read", async () => {
        const threadId = await insertThread();

        expect(await scan(threadId, undefined, "a-stranger")).toEqual({ accessible: false });
    });
});

describe("a mail watcher", () => {
    const MAIL = { connectionId: "conn-1", cooldownMinutes: 0, intervalMinutes: 5, kind: "connector", provider: "gmail" } as const;
    const message = (id: string, extra: Record<string, unknown> = {}) => {
        return { id, own: false, receivedAt: NOW, sender: "ada@example.com", snippet: "Hi", subject: "Hello", ...extra };
    };
    const contextFor = (inbox: unknown[] | Error, now: number): EventCheckContext => {
        return {
            fetchPage: async () => {
                throw new Error("not used");
            },
            holdLive: async () => false,
            now,
            readInbox: async () => {
                if (inbox instanceof Error) {
                    throw inbox;
                }

                return inbox as never;
            },
            scanThread: async () => {
                throw new Error("not used");
            },
        };
    };
    /** One check as the action performs it, against what `trigger` held when the check began. */
    const checkWith = async (trigger: unknown, inbox: unknown[] | Error, now = NOW): Promise<void> => {
        await harness.run(async (ctx: any) => await performEventCheck(ctx, trigger as never, contextFor(inbox, now)));
    };
    const mailCheck = async (id: string, inbox: unknown[] | Error, now = NOW): Promise<void> => {
        vi.setSystemTime(now);
        await checkWith(await readTrigger(id), inbox, now);
    };
    const settle = async (id: string, status: "completed" | "failed", firing = NOW): Promise<void> => {
        const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing, triggerId: id }));

        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, status }));
    };
    /** The lease a check holds while it reads: set before a snapshot is taken, so that dropping the check has a lease to clear. */
    const leased = async (id: string): Promise<void> => {
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.get("triggers", id);

            await ctx.db.patch("triggers", id, { eventState: { ...row.eventState, leasedAt: NOW } });
        });
    };
    /** A watcher past its first look that has just been given `m2`. `sent`: the queue has taken its run, which now waits to be settled. */
    const firedWatcher = async (sent = true): Promise<string> => {
        const id = await insertWatcher({ eventSource: MAIL });

        await mailCheck(id, [message("m1")]);
        await mailCheck(id, [message("m2"), message("m1")]);

        if (sent) {
            const args = scheduledRuns().at(-1);

            await harness.run(async (ctx: any) => await performEventRun(ctx, args));
        }

        return id;
    };

    it("logs only the message of a failed check, never the error behind it, which can quote the mail it was reading", async () => {
        const id = await insertWatcher({ eventSource: MAIL });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = new Error("Gmail could not be read just now.", { cause: new Error("bad reply: From: ada@example.com Subject: private figures") });

        try {
            await mailCheck(id, error);

            const logged = JSON.stringify(
                warn.mock.calls.flat().map((part) => (part instanceof Error ? { cause: String(part.cause), message: part.message } : part)),
            );

            expect(logged).toContain("Gmail could not be read just now.");
            expect(logged).not.toContain("private figures");
        } finally {
            warn.mockRestore();
        }
    });

    it("records the inbox at the first look, and starts one run for a new message", async () => {
        const id = await insertWatcher({ eventSource: MAIL });

        await mailCheck(id, [message("m1")]);

        expect(scheduledRuns()).toHaveLength(0);
        expect(await stateOf(id)).toMatchObject({ seen: ["m1"] });

        await mailCheck(id, [message("m2"), message("m1")]);

        expect(scheduledRuns()).toEqual([
            { firing: NOW, payload: expect.stringContaining("From: ada@example.com"), sensitive: true, triggerId: id, userId: USER },
        ]);
        expect(await stateOf(id)).toMatchObject({ inFlight: { firing: NOW, ids: ["m2"] }, seen: ["m1"] });
    });

    it("starts no second run for a message that is re-polled after the claim has lapsed, while its run is unsettled", async () => {
        const id = await firedWatcher();

        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);
        await mailCheck(id, [message("m2"), message("m1")], NOW + 2 * EVENT_FIRE_CLAIM_TTL_MS + 2);

        expect(scheduledRuns()).toHaveLength(1);
    });

    it("moves its cursor only when the run it was given completes", async () => {
        const id = await firedWatcher();

        expect(await stateOf(id)).toMatchObject({ seen: ["m1"] });

        await settle(id, "completed");

        const settled = await readTrigger(id);

        expect(settled.eventState.seen).toEqual(["m2", "m1"]);
        expect(settled.eventState.inFlight).toBeUndefined();

        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        expect(scheduledRuns()).toHaveLength(1);
    });

    it("offers the message again when its run failed", async () => {
        const id = await firedWatcher();

        await settle(id, "failed");

        const settled = await readTrigger(id);

        expect(settled.eventState.seen).toEqual(["m1"]);
        expect(settled.eventState.inFlight).toBeUndefined();

        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        expect(scheduledRuns()).toHaveLength(2);
    });

    it("drops a check that read the cursor before the run settled, so it cannot write the old cursor back", async () => {
        const id = await firedWatcher();

        await leased(id);

        const readBeforeSettle = await readTrigger(id);

        expect(readBeforeSettle.eventState.leasedAt).toBe(NOW);

        vi.setSystemTime(NOW + 500);
        await settle(id, "completed");
        await checkWith(readBeforeSettle, [message("m2"), message("m1")], NOW + 1000);

        const row = await readTrigger(id);

        expect(row.eventState.seen).toEqual(["m2", "m1"]);
        expect(row.eventState.inFlight).toBeUndefined();
        // The lease that check took is cleared with the commit, so dropping it is not counted as a check that never reported.
        expect(row.eventState.leasedAt).toBeUndefined();
    });

    it("lets go of its message when the queue gives the run up, and when the queued delivery lapses", async () => {
        const gaveUp = await firedWatcher(false);
        const [args] = scheduledRuns();

        enqueueJob.mockRejectedValue(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, { ...args, attempt: EVENT_RUN_MAX_ATTEMPTS - 1 }));
        enqueueJob.mockReset();

        expect(await stateOf(gaveUp)).toMatchObject({ seen: ["m1"] });
        expect(await stateOf(gaveUp)).not.toHaveProperty("inFlight");

        const lapsed = await firedWatcher();

        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { claimKey: "k", firing: NOW, triggerId: lapsed }));

        const row = await readTrigger(lapsed);

        expect(row.enabled).toBe(true);
        expect(row.eventState.inFlight).toBeUndefined();
        expect(row.eventState.seen).toEqual(["m1"]);
    });

    it("drops the text of a run waiting for the queue when the watcher is switched off, since no check will clear a copy whose settlement was lost, and keeps its firing", async () => {
        const id = await firedWatcher(false);
        const waiting = await readTrigger(id);

        expect(waiting.eventState.pendingRun.payload).not.toBe("");

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: false, triggerId: id }));

        const off = await readTrigger(id);

        expect(off.enabled).toBe(false);
        expect(off.eventState.pendingRun).toEqual({ firing: NOW, payload: "", sensitive: true });
        expect(off.eventState.inFlight).toMatchObject({ firing: NOW });
    });

    it("keeps the mail of the held firing when another occurrence is folded into a run still waiting for the queue", async () => {
        const id = await firedWatcher(false);
        const { eventState } = await readTrigger(id);

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(recordEventCheck, {
                    fire: { holds: ["m9"], key: "gmail:conn-1:message:m9:received", summary: "x" },
                    read: { armedAt: eventState.armedAt, checkedAt: eventState.checkedAt, source: MAIL },
                    state: eventState,
                    triggerId: id,
                }),
        );

        expect(await stateOf(id)).toMatchObject({ inFlight: { firing: NOW, ids: ["m2"] } });
    });

    it("lets a hold outlive every wait a queued run can have", () => {
        expect(CONNECTOR_HOLD_TTL_MS).toBeGreaterThan(EVENT_PENDING_RUN_HORIZON_MS);
    });

    it("drops the text of a run waiting for the queue when a failed check pauses the watcher, since no check will clear it", async () => {
        const id = await firedWatcher(false);

        const waiting = await readTrigger(id);

        expect(waiting.eventState.pendingRun.payload).not.toBe("");

        await mailCheck(id, new EventCheckError("This Gmail connection is no longer connected.", { permanent: true }), NOW + 1000);

        const row = await readTrigger(id);

        expect(row.enabled).toBe(false);
        expect(row.eventState.pendingRun).toEqual({ firing: NOW, payload: "", sensitive: true });
    });

    it("keeps the text dropped when the failure that pauses the watcher is the run of the very firing that waited for the queue", async () => {
        const id = await firedWatcher(false);

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES - 1; index += 1) {
            const earlier = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW + index + 1, triggerId: id }));

            await harness.run(
                async (ctx: any) => await ctx.runMutation(updateExecution, { error: "boom", executionId: earlier, status: "failed", userFixable: true }),
            );
        }

        // The pausing failure belongs to the firing whose pending copy is still on the row, and it settles that firing's hold too.
        const last = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW, triggerId: id }));

        await harness.run(
            async (ctx: any) => await ctx.runMutation(updateExecution, { error: "boom", executionId: last, status: "failed", userFixable: true }),
        );

        const row = await readTrigger(id);

        expect(row.enabled).toBe(false);
        expect(row.eventState.pendingRun.payload).toBe("");
        expect(row.eventState).not.toHaveProperty("inFlight");
    });

    it("drops the text of a run waiting for the queue when repeated failed runs pause the watcher", async () => {
        const id = await firedWatcher(false);

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW + index + 1, triggerId: id }));

            await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { error: "boom", executionId, status: "failed", userFixable: true }));
        }

        const row = await readTrigger(id);

        expect(row.enabled).toBe(false);
        expect(row.eventState.pendingRun).toEqual({ firing: NOW, payload: "", sensitive: true });
    });

    it("pauses at once and tells its owner when the connection is revoked", async () => {
        const id = await insertWatcher({ eventSource: MAIL, eventState: { seen: ["m1"] } });

        await mailCheck(id, new EventCheckError("This Gmail connection is no longer connected.", { permanent: true }));

        const row = await readTrigger(id);
        const notices = await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

        expect(row.enabled).toBe(false);
        expect(row.nextTriggerAt).toBeUndefined();
        expect(notices).toHaveLength(1);
        expect(notices[0].body).toContain("no longer connected");
        expect(scheduledRuns()).toHaveLength(0);
    });

    it("counts a tool error or an unreadable answer as a failed check that changes nothing, and pauses on the third", async () => {
        const id = await insertWatcher({ eventSource: MAIL, eventState: { seen: ["m1"] } });

        for (let index = 1; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await mailCheck(id, new EventCheckError("Gmail reported an error for this check."), NOW + index);
        }

        const failing = await readTrigger(id);

        expect(failing).toMatchObject({
            enabled: true,
            eventState: { checkFailures: TRIGGER_PAUSE_AFTER_FAILURES - 1, seen: ["m1"] },
            lastError: "Gmail reported an error for this check.",
        });
        expect(scheduledRuns()).toHaveLength(0);

        await mailCheck(id, new EventCheckError("Gmail reported an error for this check."), NOW + TRIGGER_PAUSE_AFTER_FAILURES);

        expect(await readTrigger(id)).toMatchObject({ enabled: false });
    });

    it("backs off, and never pauses, for an outage", async () => {
        const id = await insertWatcher({ eventSource: MAIL, eventState: { seen: ["m1"] } });

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES + 1; index += 1) {
            await mailCheck(id, new Error("fetch failed"), NOW + index);
        }

        expect(await readTrigger(id)).toMatchObject({ enabled: true, eventState: { seen: ["m1"] } });
    });

    it("drops a check that read the hold before the queue gave the run up, so the released hold does not come back", async () => {
        const id = await firedWatcher(false);

        await leased(id);

        const readWhileHeld = await readTrigger(id);

        expect(readWhileHeld.eventState.leasedAt).toBe(NOW);
        const [args] = scheduledRuns();

        enqueueJob.mockRejectedValue(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, { ...args, attempt: EVENT_RUN_MAX_ATTEMPTS - 1 }));
        enqueueJob.mockReset();
        await checkWith(readWhileHeld, [message("m2"), message("m1")], NOW + 1000);

        const state = await stateOf(id);

        expect(state).not.toHaveProperty("inFlight");
        expect(state.leasedAt).toBeUndefined();
        expect(state.seen).toEqual(["m1"]);
    });

    it("offers the held mail again once the queue has given the run up, instead of waiting out the hold", async () => {
        const id = await firedWatcher(false);
        const [args] = scheduledRuns();

        enqueueJob.mockRejectedValue(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, { ...args, attempt: EVENT_RUN_MAX_ATTEMPTS - 1 }));
        enqueueJob.mockReset();
        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        expect(scheduledRuns()).toHaveLength(2);
    });

    describe("whether a held firing can still settle", () => {
        const outstanding = async (id: string, now: number, firing = NOW): Promise<boolean> =>
            await harness.run(async (ctx: any) => await ctx.runQuery(isEventRunOutstanding, { firing, now, triggerId: id }));
        const execution = async (id: string, status: string, startedAt: number, firing: number | undefined = NOW): Promise<void> => {
            await harness.run(async (ctx: any) => await ctx.db.insert("triggerExecutions", { firing, startedAt, status, triggerId: id }));
        };
        /** A watcher whose firing is held and has no marker of the queue's: nothing says its run can still settle. */
        const heldOnly = async (): Promise<string> =>
            await insertWatcher({ eventSource: MAIL, eventState: { inFlight: { firing: NOW, ids: ["m2"] }, seen: ["m1"] } });

        it("is so while the queue has not taken the run", async () => {
            const waiting = await firedWatcher(false);

            expect(await outstanding(waiting, NOW + CONNECTOR_HOLD_TTL_MS)).toBe(true);
        });

        it("is so while the queue has not taken the run only for as long as a run can wait, so a hand-off that never settled does not hold the mail for ever", async () => {
            const waiting = await firedWatcher(false);

            expect(await outstanding(waiting, NOW + CONNECTOR_RUN_GRACE_MS - 1)).toBe(true);
            expect(await outstanding(waiting, NOW + CONNECTOR_RUN_GRACE_MS + 1)).toBe(false);
        });

        it("is so when the queue has taken the run but nothing has started it, until the longest a run can take", async () => {
            const accepted = await firedWatcher();

            expect(await stateOf(accepted)).toMatchObject({ acceptedFiring: NOW });
            expect(await outstanding(accepted, NOW + CONNECTOR_HOLD_TTL_MS)).toBe(true);
            expect(await outstanding(accepted, NOW + CONNECTOR_RUN_GRACE_MS + 1)).toBe(false);
        });

        it("is so while an execution of that firing runs", async () => {
            const running = await heldOnly();

            await execution(running, "running", NOW);

            expect(await outstanding(running, NOW + CONNECTOR_HOLD_TTL_MS)).toBe(true);
        });

        it("is so for a running execution however many newer executions of other runs there are", async () => {
            const running = await heldOnly();

            await execution(running, "running", NOW);
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.triggerExecutions.insertMany(
                        Array.from({ length: 12 }, (_unused, index) => {
                            return { startedAt: NOW + 1000 + index, status: "completed", triggerId: running };
                        }),
                    ),
            );

            expect(await outstanding(running, NOW + CONNECTOR_HOLD_TTL_MS)).toBe(true);
        });

        it("is not so when the firing has nothing waiting or running, or only another firing's execution", async () => {
            const idle = await heldOnly();

            await execution(idle, "running", NOW, NOW - 5);

            expect(await outstanding(idle, NOW + CONNECTOR_HOLD_TTL_MS)).toBe(false);
            expect(await outstanding(idle, NOW + CONNECTOR_HOLD_TTL_MS, NOW + 1)).toBe(false);
        });

        it("is not so for an execution that has been running longer than any run can, or one that ended", async () => {
            const stuck = await heldOnly();

            await execution(stuck, "running", NOW - CONNECTOR_RUN_GRACE_MS - 1);
            expect(await outstanding(stuck, NOW)).toBe(false);

            const ended = await firedWatcher();

            await settle(ended, "completed");
            expect(await outstanding(ended, NOW)).toBe(false);
        });

        it("clears the mark of an accepted run when its run settles, whether it completed or failed", async () => {
            const completed = await firedWatcher();
            const failed = await firedWatcher();

            await settle(completed, "completed");
            await settle(failed, "failed");

            expect(await stateOf(completed)).not.toHaveProperty("acceptedFiring");
            expect(await stateOf(failed)).not.toHaveProperty("acceptedFiring");
        });
    });

    it("sends the firing's mark that it holds mail through the queue, and again when the send is retried", async () => {
        const id = await firedWatcher(false);
        const [args] = scheduledRuns();

        expect(args).toMatchObject({ sensitive: true });

        enqueueJob.mockRejectedValueOnce(new Error("queue unavailable"));
        await harness.run(async (ctx: any) => await performEventRun(ctx, args));

        const retry = harness.scheduler.list().at(-1)!.args;

        expect(retry).toMatchObject({ attempt: 1, firing: NOW, sensitive: true, triggerId: id });

        await harness.run(async (ctx: any) => await performEventRun(ctx, retry as never));

        expect(enqueueJob.mock.calls.at(-1)?.[1]).toMatchObject({ firing: NOW, sensitive: true, triggerId: id });
    });

    it("keeps its cursor and its hold when it is switched back on, so a run that is still going can commit", async () => {
        const id = await insertWatcher({
            enabled: false,
            eventSource: MAIL,
            eventState: { acceptedFiring: NOW - 1, checkFailures: 2, inFlight: { firing: NOW - 1, ids: ["m2"] }, seen: ["m1"] },
            nextTriggerAt: undefined,
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId: id }));

        expect(await stateOf(id)).toEqual({ acceptedFiring: NOW - 1, armedAt: NOW, inFlight: { firing: NOW - 1, ids: ["m2"] }, seen: ["m1"] });
    });

    it("offers its mail again when the watcher is switched off and on before the queued run is delivered and skipped", async () => {
        const id = await firedWatcher();

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: false, triggerId: id }));
        // The delivery finds the watcher off and ends without a run: it lets go of its firing (`executeTrigger`).
        await harness.run(async (ctx: any) => await ctx.runMutation(switchOffConsumedMoment, { firing: NOW, triggerId: id }));
        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId: id }));

        const state = await stateOf(id);

        expect(state).not.toHaveProperty("inFlight");
        expect(state).not.toHaveProperty("acceptedFiring");
        expect(await harness.run(async (ctx: any) => await ctx.runQuery(isEventRunOutstanding, { firing: NOW, now: NOW + 1000, triggerId: id }))).toBe(false);

        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        expect(scheduledRuns()).toHaveLength(2);
    });

    it("hands the mail of a run that is still going to no second run when the watcher is switched off and on, and the run still commits", async () => {
        const id = await firedWatcher();
        // The run has started before the watcher is switched off: it is the one that settles after the poll.
        const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW, triggerId: id }));

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: false, triggerId: id }));
        vi.setSystemTime(NOW + 1000);
        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId: id }));
        await mailCheck(id, [message("m2"), message("m1")], NOW + EVENT_FIRE_CLAIM_TTL_MS + 1);

        expect(scheduledRuns()).toHaveLength(1);

        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, status: "completed" }));

        expect(await stateOf(id)).toMatchObject({ seen: ["m2", "m1"] });
        expect(await stateOf(id)).not.toHaveProperty("inFlight");
    });
});

describe("the check action of a mail watcher", () => {
    const MAIL = { connectionId: "conn-1", cooldownMinutes: 0, intervalMinutes: 5, kind: "connector", provider: "gmail" } as const;

    it("reads the stored watcher with its cursor and records what the check found, through the real action", async () => {
        const id = await insertWatcher({
            eventSource: MAIL,
            eventState: { inFlight: { firing: NOW - 1, ids: ["m2"] }, seen: ["m1"] },
        });

        mailbox.read.mockResolvedValueOnce([
            { id: "m2", own: false, receivedAt: NOW, sender: "a@b.c", snippet: "", subject: "" },
            { id: "m1", own: false, receivedAt: NOW, sender: "a@b.c", snippet: "", subject: "" },
        ]);
        await harness.run(
            async (ctx: any) =>
                await (runEventCheck as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(ctx, { triggerId: id }),
        );

        expect(mailbox.read).toHaveBeenCalledWith(expect.anything(), USER, { connectionId: "conn-1", now: NOW });
        expect(await stateOf(id)).toMatchObject({ checkedAt: NOW, inFlight: { firing: NOW - 1, ids: ["m2"] }, seen: ["m1"] });
    });
});

describe("the check action when a hold is old", () => {
    const MAIL = { connectionId: "conn-1", cooldownMinutes: 0, intervalMinutes: 5, kind: "connector", provider: "gmail" } as const;
    const runCheck = async (id: string): Promise<void> => {
        await harness.run(
            async (ctx: any) =>
                await (runEventCheck as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(ctx, { triggerId: id }),
        );
    };
    const inbox = [
        { id: "m2", own: false, receivedAt: NOW, sender: "a@b.c", snippet: "", subject: "" },
        { id: "m1", own: false, receivedAt: NOW, sender: "a@b.c", snippet: "", subject: "" },
    ];

    it("keeps the hold of a run the queue has taken but not delivered, past the hold's lifetime", async () => {
        const firing = NOW - CONNECTOR_HOLD_TTL_MS - 1;
        const id = await insertWatcher({
            eventSource: MAIL,
            eventState: { acceptedFiring: firing, inFlight: { firing, ids: ["m2"] }, seen: ["m1"] },
        });

        mailbox.read.mockResolvedValue(inbox);
        await runCheck(id);

        expect(scheduledRuns()).toHaveLength(0);
        expect(await stateOf(id)).toMatchObject({ acceptedFiring: firing, inFlight: { firing, ids: ["m2"] } });
    });

    it("keeps the hold while the firing's run is still waiting for the queue, and offers the mail again once nothing can settle it", async () => {
        const firing = NOW - CONNECTOR_HOLD_TTL_MS - 1;
        const id = await insertWatcher({
            eventSource: MAIL,
            eventState: { inFlight: { firing, ids: ["m2"] }, pendingRun: { firing, payload: "x" }, seen: ["m1"] },
        });

        mailbox.read.mockResolvedValue(inbox);
        await runCheck(id);

        expect(scheduledRuns()).toHaveLength(0);
        expect(await stateOf(id)).toMatchObject({ inFlight: { firing, ids: ["m2"] } });

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", id, { eventState: { inFlight: { firing, ids: ["m2"] }, seen: ["m1"] } }));
        await runCheck(id);

        expect(scheduledRuns()).toHaveLength(1);
    });
});
