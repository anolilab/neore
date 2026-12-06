/**
 * A routine that names a messenger connection asks for one announcement when a run finishes with a chat; one that names
 * none, or whose run failed, asks for nothing. The announcement itself is `notifications/messenger-delivery.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createExecution, updateExecution } from "./functions";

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

/** One run from start to finish, as `executeTrigger` drives it. */
const run = async (triggerId: string, args: Record<string, unknown>): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const executionId = (await ctx.runMutation(createExecution, { triggerId })) as string;

        await ctx.runMutation(updateExecution, { executionId, ...args });

        return executionId;
    });

beforeEach(() => {
    announcements.length = 0;
    harness = lunoraTest(schema as never);
});

describe("announcing a finished routine run", () => {
    it("asks once per run, naming the routine and the chat it made", async () => {
        const triggerId = await insertTrigger({ deliverTo: "conn-1" });
        const executionId = await run(triggerId, { status: "completed", threadId: "thread-1" });

        expect(announcements).toEqual([
            { connectionId: "conn-1", kind: "trigger", name: "Daily brief", runKey: executionId, threadId: "thread-1", userId: USER },
        ]);
    });

    it("asks for nothing when the routine names no connection, the run failed, or it made no chat", async () => {
        await run(await insertTrigger(), { status: "completed", threadId: "thread-1" });

        const named = await insertTrigger({ deliverTo: "conn-1" });

        await run(named, { error: "The model is gone.", status: "failed", threadId: "thread-2" });
        await run(named, { status: "completed" });

        expect(announcements).toEqual([]);
    });
});
