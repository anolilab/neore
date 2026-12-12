/** The force-stop route stops the run its id names through `stopRun`, on the thread owner's shard, and leaves a host-run thread to the app. */
import { describe, expect, it, vi } from "vitest";

import { THREAD_LOCKED_CODE } from "../lib/thread-lock";
import { ROUTES } from "./routes";

const stopRoute = ROUTES.find((candidate) => candidate.operationId === "stopRun");

/** A fake ctx: the grant lookup (it carries a `userId`) answers `grantOwner`, the thread read answers `thread`. */
const input = (
    thread: Record<string, unknown> | null,
    {
        answer = { status: "stopped", stopped: true },
        grantOwner = null,
        threadId = "t1",
    }: { answer?: Record<string, unknown>; grantOwner?: string | null; threadId?: string } = {},
) => {
    const runMutation = vi.fn(async () => answer);
    const runQuery = vi.fn(async (_reference: unknown, args: { userId?: string }) => (args.userId === undefined ? thread : grantOwner));
    const forShard = vi.fn(() => {
        return { runMutation, runQuery };
    });
    const ctx = { forShard, runMutation, runQuery };

    return { forShard, input: { ctx, identity: { userId: "owner" }, params: { streamId: "s1", threadId }, query: {} }, runMutation };
};

describe("POST /threads/{threadId}/runs/{streamId}/stop", () => {
    it("is a chat write, listed as the stop_run tool", () => {
        expect(stopRoute?.scopes).toEqual([["chat", "write"]]);
        expect(stopRoute?.mcp?.map((entry) => entry.tool)).toEqual(["stop_run"]);
    });

    it("stops the named run and says whether it did", async () => {
        const { input: request, runMutation } = input({ _id: "t1", status: "running", userId: "owner" });

        await expect(stopRoute?.handler(request as never)).resolves.toEqual({ data: { status: "stopped", stopped: true, streamId: "s1" } });
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), { streamId: "s1", threadId: "t1" });
    });

    it("answers 200 stopped: false with the final status for the thread's latest run that already ended", async () => {
        const { input: request } = input({ _id: "t1", status: "active", userId: "owner" }, { answer: { outcome: "finished", status: "done", stopped: false } });

        await expect(stopRoute?.handler(request as never)).resolves.toEqual({ data: { status: "done", stopped: false, streamId: "s1" } });
    });

    it("answers 409 run_superseded, with the run's final status, when a newer run replaced it", async () => {
        const { input: request } = input(
            { _id: "t1", status: "running", userId: "owner" },
            { answer: { outcome: "superseded", status: "done", stopped: false } },
        );

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "run_superseded", details: { status: "done" }, status: 409 });
    });

    it("answers 404 not_found for an id that is no run of this thread", async () => {
        const { input: request } = input({ _id: "t1", status: "active", userId: "owner" }, { answer: { outcome: "not_found", stopped: false } });

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "not_found" });
    });

    it("stops a run in a thread shared with the caller on its owner's shard", async () => {
        const {
            forShard,
            input: request,
            runMutation,
        } = input({ _id: "t-shared", status: "running", userId: "someone-else" }, { grantOwner: "someone-else", threadId: "t-shared" });

        await expect(stopRoute?.handler(request as never)).resolves.toEqual({ data: { status: "stopped", stopped: true, streamId: "s1" } });
        expect(forShard).toHaveBeenLastCalledWith("someone-else");
        expect(runMutation).toHaveBeenCalledOnce();
    });

    it("answers a missing thread as not found and stops nothing", async () => {
        const { input: request, runMutation } = input(null, { threadId: "t-missing" });

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "not_found" });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("answers a shard the key can no longer reach as not found", async () => {
        const { input: request } = input({ _id: "t1", status: "running", userId: "owner" });

        request.ctx.runMutation.mockRejectedValueOnce(Object.assign(new Error("Shard access forbidden"), { code: "FORBIDDEN_SHARD" }));

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "not_found" });
    });

    it("answers a lock that lands after the read as not found", async () => {
        const { input: request } = input({ _id: "t1", status: "running", userId: "owner" });

        request.ctx.runMutation.mockRejectedValueOnce(Object.assign(new Error("This chat is locked."), { data: { code: THREAD_LOCKED_CODE } }));

        await expect(stopRoute?.handler(request as never)).rejects.toMatchObject({ code: "not_found" });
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
