/** The force-stop route stops the run its id names through `stopRun`, and leaves a host-run thread to the app. */
import { describe, expect, it, vi } from "vitest";

import { ROUTES } from "./routes";

const stopRoute = ROUTES.find((candidate) => candidate.operationId === "stopRun");

const input = (thread: Record<string, unknown>, stopped = true) => {
    const runMutation = vi.fn(async () => {
        return { stopped };
    });
    const ctx = { runMutation, runQuery: vi.fn(async () => thread) };

    return { input: { ctx, identity: { userId: "owner" }, params: { streamId: "s1", threadId: "t1" }, query: {} }, runMutation };
};

describe("POST /threads/{threadId}/runs/{streamId}/stop", () => {
    it("is a chat write, listed as the stop_run tool", () => {
        expect(stopRoute?.scopes).toEqual([["chat", "write"]]);
        expect(stopRoute?.mcp?.map((entry) => entry.tool)).toEqual(["stop_run"]);
    });

    it("stops the named run and says whether it did", async () => {
        const { input: request, runMutation } = input({ _id: "t1", status: "running", userId: "owner" });

        await expect(stopRoute?.handler(request as never)).resolves.toEqual({ data: { stopped: true, streamId: "s1" } });
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), { streamId: "s1", threadId: "t1" });
    });

    it("answers stopped: false for a run that already ended", async () => {
        const { input: request } = input({ _id: "t1", status: "active", userId: "owner" }, false);

        await expect(stopRoute?.handler(request as never)).resolves.toEqual({ data: { stopped: false, streamId: "s1" } });
    });

    it("refuses a host-run thread and stops nothing", async () => {
        const { input: request, runMutation } = input({ _id: "t1", runner: "host", status: "running", userId: "owner" });

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "host_thread_read_only" });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("answers a locked thread as not found", async () => {
        const { input: request, runMutation } = input({ _id: "t1", lockedAt: 1, status: "running", userId: "owner" });

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "not_found" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
