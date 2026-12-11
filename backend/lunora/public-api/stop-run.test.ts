/** POST /threads/{threadId}/runs/{runId}/stop answers each outcome of `abortThreadStream` and refuses what it cannot stop. */
import { describe, expect, it, vi } from "vitest";

import { ROUTES } from "./routes";

vi.mock("../lib/thread-shard", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/thread-shard")>()), threadShardFor: async (_ctx: unknown, userId: string) => userId };
});
vi.mock("../lib/http-shard", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/http-shard")>()), shardContext: (ctx: unknown) => ctx };
});

const route = ROUTES.find((candidate) => candidate.operationId === "stopRun");

const request = (thread: Record<string, unknown>, stop: Record<string, unknown>) => {
    const runMutation = vi.fn(async () => stop);
    const ctx = { runMutation, runQuery: vi.fn(async () => thread) };

    return { input: { ctx, identity: { userId: "owner" }, params: { runId: "s1", threadId: "t1" }, query: {} }, runMutation };
};

const cloudThread = { _id: "t1", status: "running", userId: "owner" };

describe("POST /threads/{threadId}/runs/{runId}/stop", () => {
    it("is a chat-write route that can conflict", () => {
        expect(route?.method).toBe("post");
        expect(route?.path).toBe("/threads/{threadId}/runs/{runId}/stop");
        expect(route?.scopes).toStrictEqual([["chat", "write"]]);
        expect(route?.mayConflict).toBe(true);
    });

    it("stops the current run, naming it", async () => {
        const { input, runMutation } = request(cloudThread, { aborted: true, outcome: "stopped" });

        await expect(route?.handler(input as never)).resolves.toEqual({ data: { runId: "s1", status: "stopped", stopped: true, threadId: "t1" } });
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), { streamId: "s1", threadId: "t1" });
    });

    it("answers a conflict for a run that a newer run replaced", async () => {
        const { input } = request(cloudThread, { aborted: false, outcome: "superseded", status: "done" });

        await expect(route?.handler(input as never)).rejects.toMatchObject({ code: "conflict" });
    });

    it("answers success with the final status for a run that already ended", async () => {
        const { input } = request(cloudThread, { aborted: false, outcome: "finished", status: "error" });

        await expect(route?.handler(input as never)).resolves.toEqual({ data: { runId: "s1", status: "error", stopped: false, threadId: "t1" } });
    });

    it("does not find a run of another thread", async () => {
        const { input } = request(cloudThread, { aborted: false, outcome: "not_found" });

        await expect(route?.handler(input as never)).rejects.toMatchObject({ code: "not_found" });
    });

    it("refuses a host-run thread and stops nothing", async () => {
        const { input, runMutation } = request({ ...cloudThread, runner: "host" }, { aborted: true, outcome: "stopped" });

        await expect(route?.handler(input as never)).rejects.toMatchObject({ code: "conflict" });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("rejects a malformed run id before any read", async () => {
        const { input, runMutation } = request(cloudThread, {});

        await expect(route?.handler({ ...input, params: { runId: "a/b", threadId: "t1" } } as never)).rejects.toMatchObject({ code: "invalid_request" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
