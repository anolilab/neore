/**
 * A trigger that keeps failing for a reason its owner can fix pauses itself and
 * says so. Only those failures count; a transient one neither counts nor resets,
 * a success starts over, and a settled run is never counted twice.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentRunError } from "../chat/lib/agent-run";
import type { AgentRunErrorKind } from "../chat/lib/agent-run";
import schema from "../schema";
import { isUserFixableRunError } from "./execute";
import {
    advanceStreak,
    isModelUnavailableRefusal,
    modelUnavailableMessage,
    pausedNoticeBody,
    runOutcome,
    TRIGGER_PAUSE_AFTER_FAILURES,
} from "./failure-streak";
import { admitTriggerRun, createExecution, setTriggerEnabledInternal, settleWorkflowRun, updateExecution } from "./functions";

type Harness = ReturnType<typeof lunoraTest>;

const USER = "user-a";

let harness: Harness;

const insertTrigger = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                cronExpression: "0 9 * * *",
                enabled: true,
                model: "m",
                name: "Daily",
                triggerCount: 0,
                type: "schedule",
                updatedAt: 1,
                userId: USER,
                ...overrides,
            }),
    );

const readTrigger = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("triggers", id));

const fieldOf = async (id: string, key: "enabled" | "failureStreak"): Promise<unknown> => {
    const trigger = await readTrigger(id);

    return trigger[key];
};

const startRun = async (triggerId: string): Promise<string> => await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { triggerId }));

const settle = async (executionId: string, status: "completed" | "failed", userFixable?: boolean): Promise<void> => {
    await harness.run(
        async (ctx: any) =>
            await ctx.runMutation(updateExecution, {
                executionId,
                status,
                ...(status === "failed" && { error: "The model is gone." }),
                ...(userFixable !== undefined && { userFixable }),
            }),
    );
};

/** One run from start to finish, as `executeTrigger` drives it. */
const run = async (triggerId: string, status: "completed" | "failed", userFixable?: boolean): Promise<string> => {
    const executionId = await startRun(triggerId);

    await settle(executionId, status, userFixable);

    return executionId;
};

const failFixable = async (triggerId: string): Promise<string> => await run(triggerId, "failed", true);

/** Notifications whose dedupe key starts with `prefix`. */
const noticesKeyed = async (prefix: string): Promise<Awaited<ReturnType<typeof notices>>> => {
    const rows = await notices();

    return rows.filter((row) => row.dedupeKey?.startsWith(prefix));
};

const notices = async (): Promise<{ body?: string; dedupeKey?: string; outcome?: string; title: string; type: string }[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("advanceStreak", () => {
    it("counts a user-fixable failure, keeps the streak through a transient one and clears it on success", () => {
        expect(advanceStreak(1, "user-fixable")).toEqual({ pause: false, streak: 2 });
        expect(advanceStreak(2, "transient")).toEqual({ pause: false, streak: 2 });
        expect(advanceStreak(2, "success")).toEqual({ pause: false, streak: 0 });
    });

    it("pauses on the failure that reaches the threshold", () => {
        expect(advanceStreak(TRIGGER_PAUSE_AFTER_FAILURES - 1, "user-fixable")).toEqual({ pause: true, streak: TRIGGER_PAUSE_AFTER_FAILURES });
    });

    it("pauses on the first failure no later run can cure", () => {
        expect(advanceStreak(0, "permanent")).toEqual({ pause: true, streak: 1 });
        expect(runOutcome("failed", true, true)).toBe("permanent");
        expect(runOutcome("completed", true, true)).toBe("success");
    });

    it("says only why a permanently failing trigger paused, not how many runs it took", () => {
        expect(pausedNoticeBody("You left.", true)).toBe("Paused. You left.");
    });
});

describe("what counts as user-fixable", () => {
    it.each<[AgentRunErrorKind, boolean]>([
        ["custom-endpoint", true],
        ["left-organization", true],
        ["local-endpoint", true],
        ["plan-required", true],
        ["skill", false],
        ["stale-approval", false],
    ])("a run error of kind %s: %s", (kind, expected) => {
        expect(isUserFixableRunError(new AgentRunError(kind, "x"))).toBe(expected);
    });

    it("never counts an error that is not the run's own refusal", () => {
        expect(isUserFixableRunError(new Error("Gateway model proxy failed (502)"))).toBe(false);
        expect(isUserFixableRunError("Custom endpoint missing or disabled")).toBe(false);
    });

    it("recognises the model refusal admission writes, and not the daily limit", () => {
        expect(isModelUnavailableRefusal(modelUnavailableMessage("gpt-x"))).toBe(true);
        expect(isModelUnavailableRefusal("You've reached your daily limit for task runs. Run the task again tomorrow.")).toBe(false);
    });
});

describe("pausing a trigger after repeated user-fixable failures", () => {
    it("pauses on the first run its owner can never cure (they left its organization), and says why", async () => {
        const triggerId = await insertTrigger();
        const executionId = await startRun(triggerId);

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(updateExecution, { error: "You left.", executionId, permanent: true, status: "failed", userFixable: true }),
        );

        // The cause is on the trigger too, written with the pause, so the trigger list names it.
        expect(await readTrigger(triggerId)).toMatchObject({ enabled: false, failureStreak: 1, lastError: "You left." });
        expect(await noticesKeyed("trigger-paused:")).toMatchObject([{ body: "Paused. You left." }]);
    });

    it("restores a lost permanent pause notice with the same cause on a redelivery that does not repeat it", async () => {
        const triggerId = await insertTrigger();
        const executionId = await startRun(triggerId);

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(updateExecution, { error: "You left.", executionId, permanent: true, status: "failed", userFixable: true }),
        );
        // The notice was lost.
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("notifications").collect();

            for (const row of rows) {
                await ctx.db.delete("notifications", row._id);
            }
        });
        // A redelivered settlement, without `permanent`.
        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { error: "You left.", executionId, status: "failed", userFixable: true }));

        expect(await noticesKeyed("trigger-paused:")).toMatchObject([{ body: "Paused. You left." }]);
    });

    it("pauses on the Nth failure in a row, not before", async () => {
        const triggerId = await insertTrigger();

        for (let index = 1; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await failFixable(triggerId);
        }

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: TRIGGER_PAUSE_AFTER_FAILURES - 1 });

        await failFixable(triggerId);

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: false, failureStreak: TRIGGER_PAUSE_AFTER_FAILURES });
    });

    it("never pauses on transient failures, however many", async () => {
        const triggerId = await insertTrigger();

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES * 2; index += 1) {
            await run(triggerId, "failed");
        }

        const trigger = await readTrigger(triggerId);

        expect(trigger.enabled).toBe(true);
        expect(trigger.failureStreak ?? 0).toBe(0);
    });

    it("counts how a workflow it started ended, not that it started", async () => {
        const triggerId = await insertTrigger();
        const endOf = async (status: "completed" | "failed", counts: boolean): Promise<void> => {
            const executionId = await startRun(triggerId);

            await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, status: "completed", workflowExecutionId: "run-1" }));
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(settleWorkflowRun, { counts, error: "No", startedAt: Date.now(), status, triggerId, workflowExecutionId: "run-1" }),
            );
        };

        await endOf("failed", true);
        await endOf("failed", false);
        await endOf("failed", true);
        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 2 });

        await endOf("completed", true);
        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 0 });

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await endOf("failed", true);
        }

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: false, lastError: "No" });
    });

    it("leaves the streak alone on a transient failure between user-fixable ones", async () => {
        const triggerId = await insertTrigger();

        await failFixable(triggerId);
        await run(triggerId, "failed", false);
        await failFixable(triggerId);

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 2 });

        await failFixable(triggerId);

        expect(await fieldOf(triggerId, "enabled")).toBe(false);
    });

    it("starts the streak over after a success", async () => {
        const triggerId = await insertTrigger();

        await failFixable(triggerId);
        await failFixable(triggerId);
        await run(triggerId, "completed");

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 0 });

        await failFixable(triggerId);
        await failFixable(triggerId);

        expect(await fieldOf(triggerId, "enabled")).toBe(true);
    });

    it("counts a run once when its settle is delivered again", async () => {
        const triggerId = await insertTrigger();
        const executionId = await startRun(triggerId);

        await settle(executionId, "failed", true);
        await settle(executionId, "failed", true);
        await settle(executionId, "failed", true);

        expect(await fieldOf(triggerId, "failureStreak")).toBe(1);
    });

    it("does not count a failure reported for a run that already completed", async () => {
        const triggerId = await insertTrigger({ failureStreak: 1 });
        const executionId = await startRun(triggerId);

        await settle(executionId, "completed");
        await settle(executionId, "failed", true);

        expect(await fieldOf(triggerId, "failureStreak")).toBe(0);
    });

    it("notifies the owner once, under a key naming the trigger and the pausing run", async () => {
        const triggerId = await insertTrigger();
        let pausingRun = "";

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            pausingRun = await failFixable(triggerId);
        }

        // Delivered again, and a manual run of the paused trigger failing the same way: neither may notify again.
        await settle(pausingRun, "failed", true);
        await failFixable(triggerId);

        const paused = await noticesKeyed("trigger-paused:");

        expect(paused).toHaveLength(1);
        expect(paused[0]).toMatchObject({
            dedupeKey: `trigger-paused:${triggerId}:${pausingRun}`,
            outcome: "failure",
            title: "Daily",
            type: "trigger",
        });
        expect(paused[0]?.body).toContain("Paused after");
        // The pausing run is announced by the pause alone, not by a second failure notice.
        expect(await noticesKeyed(`trigger:${pausingRun}`)).toHaveLength(0);
    });

    it("starts a new episode, with its own notification, after the owner turns it back on", async () => {
        const triggerId = await insertTrigger();

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await failFixable(triggerId);
        }

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId }));

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 0 });

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            await failFixable(triggerId);
        }

        expect(await noticesKeyed("trigger-paused:")).toHaveLength(2);
    });

    it("leaves the streak alone when the trigger is enabled while already on", async () => {
        const triggerId = await insertTrigger({ failureStreak: 2 });

        await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId }));

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 2 });
    });

    it("does not count a run that started before the owner turned the trigger back on", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            vi.setSystemTime(1000);

            const triggerId = await insertTrigger({ enabled: false });
            const stale: string[] = [];

            for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
                stale.push(await startRun(triggerId));
            }

            vi.setSystemTime(2000);
            await harness.run(async (ctx: any) => await ctx.runMutation(setTriggerEnabledInternal, { enabled: true, triggerId }));

            for (const executionId of stale) {
                await settle(executionId, "failed", true);
            }

            expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 0 });

            vi.setSystemTime(3000);
            await failFixable(triggerId);

            expect(await fieldOf(triggerId, "failureStreak")).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("leaves a settled execution unchanged when a later settlement disagrees", async () => {
        const triggerId = await insertTrigger();
        const executionId = await run(triggerId, "completed");

        await settle(executionId, "failed", true);

        const row = await harness.run(async (ctx: any) => await ctx.db.get("triggerExecutions", executionId));

        expect(row).toMatchObject({ status: "completed" });
        expect(row.error).toBeUndefined();
        expect((await fieldOf(triggerId, "failureStreak")) ?? 0).toBe(0);
        expect(await noticesKeyed(`trigger:${executionId}`)).toHaveLength(1);
        expect(await noticesKeyed(`trigger:${executionId}`).then((rows) => rows[0]?.outcome)).toBe("success");
    });

    it("re-sends a lost pause notice, as the pause notice, when the settlement is delivered again", async () => {
        const triggerId = await insertTrigger();
        let pausingRun = "";

        for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
            pausingRun = await failFixable(triggerId);
        }

        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("notifications").collect();

            for (const row of rows) {
                await ctx.db.delete("notifications", row._id);
            }
        });

        await settle(pausingRun, "failed", true);

        const paused = await noticesKeyed("trigger-paused:");

        expect(paused).toHaveLength(1);
        expect(paused[0]?.dedupeKey).toBe(`trigger-paused:${triggerId}:${pausingRun}`);
        expect(await noticesKeyed(`trigger:${pausingRun}`)).toHaveLength(0);
        expect(await fieldOf(triggerId, "failureStreak")).toBe(TRIGGER_PAUSE_AFTER_FAILURES);
    });

    it("ignores failures from runs that started before a success that settled first", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            vi.setSystemTime(1000);

            const triggerId = await insertTrigger();
            const older: string[] = [];

            for (let index = 0; index < TRIGGER_PAUSE_AFTER_FAILURES; index += 1) {
                older.push(await startRun(triggerId));
            }

            vi.setSystemTime(2000);
            await run(triggerId, "completed");

            for (const executionId of older) {
                await settle(executionId, "failed", true);
            }

            expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, failureStreak: 0 });
            expect(await noticesKeyed("trigger-paused:")).toHaveLength(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("skips an automatic run of a trigger that was paused after the caller checked it, leaving no row and no notice", async () => {
        const triggerId = await insertTrigger({ enabled: false });
        const executionId = await startRun(triggerId);
        const admit = async (requireEnabled: boolean): Promise<unknown> =>
            await harness.run(async (ctx: any) => await ctx.runMutation(admitTriggerRun, { executionId, requireEnabled, triggerId }));

        expect(await admit(true)).toEqual({ skipped: "disabled" });
        expect(await harness.run(async (ctx: any) => await ctx.db.get("triggerExecutions", executionId))).toBeNull();
        expect(await notices()).toHaveLength(0);
        // A manual "Run now" does not ask for it, so a disabled trigger still reaches the rest of admission (it is an execution of its own).
        const manualId = await startRun(triggerId);

        expect(
            await harness.run(async (ctx: any) => await ctx.runMutation(admitTriggerRun, { executionId: manualId, requireEnabled: false, triggerId })),
        ).not.toEqual({
            skipped: "disabled",
        });
    });
});
