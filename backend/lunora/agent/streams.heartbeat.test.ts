/**
 * A stream that stops being heard from is ended by its timeout. The heartbeat only stamps the stream, and the timeout reads
 * the stamp when it fires: a heartbeat that replaced the job could lose both jobs when its own mutation failed.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { heartbeat, resetThreadStatusToActive, timeoutStream } from "./streams";

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const MINUTE = 60_000;
const START = 1_700_000_000_000;

let harness: ReturnType<typeof lunoraTest>;
let streamId: string;

const stream = async (): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("streamingMessages", streamId));

/** Moves the wall clock and the scheduler's clock on together, running what comes due on the way. */
const pass = async (minutes: number): Promise<void> => {
    for (let minute = 0; minute < minutes; minute += 1) {
        vi.setSystemTime(Date.now() + MINUTE);
        await harness.scheduler.advance(MINUTE);
    }
};

const beat = async (): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.runMutation(heartbeat, { streamId }));
};

beforeEach(async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    harness = lunoraTest(schema as never, {
        functions: {
            "agent_streams:resetThreadStatusToActive": resetThreadStatusToActive as never,
            "agent_streams:timeoutStream": timeoutStream as never,
        },
        now: START,
    });
    await harness.mutation(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { createdAt: 1, status: "running", title: "T", updatedAt: 1, userId: "owner" });
        const state = { kind: "streaming", lastHeartbeat: START };

        streamId = await ctx.db.insert("streamingMessages", { order: 0, state, stateKind: "streaming", stepOrder: 0, threadId, userId: "owner" });

        const timeoutFunctionId = await ctx.scheduler.runAfter(10 * MINUTE, "agent_streams:timeoutStream", { streamId });

        await ctx.db.patch("streamingMessages", streamId, { state: { ...state, timeoutFnId: timeoutFunctionId } });
    });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("the timeout of a stream", () => {
    it("ends a stream that was never heard from", async () => {
        await pass(9);

        await expect(stream()).resolves.toMatchObject({ stateKind: "streaming" });

        await pass(1);

        await expect(stream()).resolves.toMatchObject({ state: { kind: "aborted", reason: "timeout" }, stateKind: "aborted" });
    });

    it("counts from the last heartbeat, with one job waiting at any time", async () => {
        await pass(8);
        await beat();

        expect(harness.scheduler.list()).toHaveLength(1);

        await pass(9);

        await expect(stream()).resolves.toMatchObject({ stateKind: "streaming" });
        expect(harness.scheduler.list()).toHaveLength(1);

        await pass(1);

        await expect(stream()).resolves.toMatchObject({ state: { kind: "aborted", reason: "timeout" } });
    });

    it("still comes when a heartbeat's mutation failed", async () => {
        await pass(8);

        const failing = harness.mutation(async (ctx: any) => {
            await ctx.runMutation(heartbeat, { streamId });

            throw new Error("rolled back");
        });

        await expect(failing).rejects.toThrow("rolled back");
        await pass(2);

        await expect(stream()).resolves.toMatchObject({ state: { kind: "aborted", reason: "timeout" } });
    });
});
