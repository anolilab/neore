/**
 * A routine that names a messenger connection asks for one announcement when a run finishes with a chat; one that names
 * none, or whose run failed, asks for nothing. The announcement itself is `notifications/messenger-delivery.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createExecution, updateExecution } from "./functions";
import { collectTriggerRunsForExport, collectTriggersForExport } from "./gdpr";

const state = vi.hoisted(() => {
    return { announcements: [] as Record<string, unknown>[], outcome: "queued" as "failed" | "queued" | "skipped" };
});

vi.mock("../notifications/messenger-delivery", () => {
    return {
        queueMessengerDelivery: async (_ctx: unknown, run: Record<string, unknown>) => {
            state.announcements.push(run);

            return state.outcome;
        },
    };
});

const USER = "user-a";

let harness: ReturnType<typeof lunoraTest>;

const insertTrigger = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                cronExpression: "0 9 * * *",
                enabled: true,
                model: "m",
                name: "Daily brief",
                triggerCount: 0,
                type: "schedule",
                updatedAt: 1,
                userId: USER,
                ...overrides,
            }),
    );

/** The same settlement again, as a redelivered queue job or a catch path sends it. */
const settleAgain = async (executionId: string, args: Record<string, unknown>): Promise<void> =>
    await harness.run(async (ctx: any) => {
        await ctx.runMutation(updateExecution, { executionId, ...args });
    });

/** One run from start to finish, as `executeTrigger` drives it. */
const run = async (triggerId: string, args: Record<string, unknown>): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const executionId = (await ctx.runMutation(createExecution, { triggerId })) as string;

        await ctx.runMutation(updateExecution, { executionId, ...args });

        return executionId;
    });

beforeEach(() => {
    state.announcements.length = 0;
    state.outcome = "queued";
    harness = lunoraTest(schema as never);
});

describe("announcing a finished routine run", () => {
    it("asks once per run, naming the routine and the chat it made", async () => {
        const triggerId = await insertTrigger({ deliverTo: "conn-1" });
        const executionId = await run(triggerId, { status: "completed", threadId: "thread-1" });

        expect(state.announcements).toEqual([
            { connectionId: "conn-1", kind: "trigger", name: "Daily brief", runKey: executionId, sourceId: triggerId, threadId: "thread-1", userId: USER },
        ]);
    });

    it("asks for nothing when the routine names no connection, the run failed, or it made no chat", async () => {
        await run(await insertTrigger(), { status: "completed", threadId: "thread-1" });

        const named = await insertTrigger({ deliverTo: "conn-1" });

        await run(named, { error: "The model is gone.", status: "failed", threadId: "thread-2" });
        await run(named, { status: "completed" });

        expect(state.announcements).toEqual([]);
    });

    it("owes a redelivered settlement only what was owed when the run first settled", async () => {
        const triggerId = await insertTrigger();
        const executionId = await run(triggerId, { status: "completed", threadId: "thread-1" });

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { deliverTo: "conn-1" }));
        await settleAgain(executionId, { status: "completed", threadId: "thread-1" });

        expect(state.announcements).toEqual([]);
    });

    it("retries an announcement that could not be scheduled on a redelivery, and never repeats one that was", async () => {
        const triggerId = await insertTrigger({ deliverTo: "conn-1" });

        state.outcome = "failed";

        const executionId = await run(triggerId, { status: "completed", threadId: "thread-1" });

        state.outcome = "queued";
        await settleAgain(executionId, { status: "completed", threadId: "thread-1" });

        // Scheduled by now: the run remembers it, so a redelivery after its claim has expired sends nothing more.
        await settleAgain(executionId, { status: "completed", threadId: "thread-1" });
        await settleAgain(executionId, { status: "completed", threadId: "thread-1" });

        expect(state.announcements).toHaveLength(2);
    });

    it("keeps the destination the run was owed even when the routine names another one later", async () => {
        const triggerId = await insertTrigger({ deliverTo: "conn-1" });

        state.outcome = "failed";

        const executionId = await run(triggerId, { status: "completed", threadId: "thread-1" });

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { deliverTo: "conn-2" }));
        state.outcome = "queued";
        await settleAgain(executionId, { status: "completed", threadId: "thread-1" });

        expect(state.announcements.map((entry) => entry.connectionId)).toEqual(["conn-1", "conn-1"]);
    });

    it("exports where a routine announces its runs, and where each run owed its announcement", async () => {
        const triggerId = await insertTrigger({ deliverTo: "conn-1" });

        await run(triggerId, { status: "completed", threadId: "thread-1" });
        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { deliverTo: "conn-2" }));

        const exported = await harness.run(async (ctx: any) => {
            const { triggers } = await ctx.runQuery(collectTriggersForExport, { userId: USER });
            const { runs } = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: USER });

            return { runs, triggers };
        });

        // The routine's setting now, and the destination the run was owed, which the setting cannot reconstruct.
        expect(exported.triggers[0]).toMatchObject({ deliverTo: "conn-2" });
        expect(exported.runs[0]).toMatchObject({ deliverTo: "conn-1" });
    });
});
