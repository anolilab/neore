import { describe, expect, it, vi } from "vitest";

import type { CommitClient } from "./api";
import { MAX_PAGES, openPullRequest, readChangedFiles, readCommitStatus, sendCommit, stopCommit } from "./api";

const fake = (parts: { action?: unknown; mutation?: unknown; query?: unknown }) => parts as unknown as CommitClient;

/** A client whose mutation answers `value`, or fails with `error`. */
const answering = (value: unknown) => fake({ mutation: vi.fn().mockResolvedValue(value) });
const failing = (error: unknown) => fake({ mutation: vi.fn().mockRejectedValue(error) });

const fileOf = (path: string) => {
    return { path };
};

const assistant = (...paths: string[]) => {
    return { hostChanges: { files: paths.map((path) => fileOf(path)) }, role: "assistant" };
};

describe(readChangedFiles, () => {
    it("lists the files of every page, the older turns first, once each, and asks for no patches", async () => {
        const query = vi.fn(async (_ref: unknown, args: { paginationOpts: { cursor: string | null } }) => {
            // The server answers the newest page first, each page oldest first inside.
            if (args.paginationOpts.cursor === null) {
                return { continueCursor: "older", isDone: false, page: [assistant("b.ts"), { role: "user" }, assistant("c.ts", "a.ts")] };
            }

            return { continueCursor: "end", isDone: true, page: [assistant("a.ts", "z.ts")] };
        });

        const result = await readChangedFiles(fake({ query }), "t1");

        expect(result).toStrictEqual({ olderUnread: false, paths: ["a.ts", "z.ts", "b.ts", "c.ts"] });
        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[0]?.[1]).toMatchObject({ paginationOpts: { cursor: null }, threadId: "t1", withoutPatches: true });
        expect(query.mock.calls[1]?.[1]).toMatchObject({ paginationOpts: { cursor: "older" } });
    });

    it("says the older messages were not read when the chat is longer than the pages it reads", async () => {
        const query = vi.fn().mockResolvedValue({ continueCursor: "more", isDone: false, page: [assistant("a.ts")] });

        const result = await readChangedFiles(fake({ query }), "t1");

        expect(query).toHaveBeenCalledTimes(MAX_PAGES);
        expect(result).toStrictEqual({ olderUnread: true, paths: ["a.ts"] });
    });

    it("fails when a page cannot be read, with no partial list", async () => {
        const query = vi.fn().mockRejectedValue(new Error("offline"));

        await expect(readChangedFiles(fake({ query }), "t1")).rejects.toThrow("offline");
    });
});

describe(sendCommit, () => {
    const input = { message: "fix: a thing", paths: ["a.ts"], threadId: "t1" };

    it("is started only with the id of the call the server queued, and is never repeated or held for later", async () => {
        const mutation = vi.fn().mockResolvedValue({ callId: "c1", sent: true });

        expect(await sendCommit(fake({ mutation }), input)).toStrictEqual({ callId: "c1", kind: "started" });
        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[1]).toStrictEqual(input);
        expect(mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });
    });

    it("is refused with the reason the server gave, never started", async () => {
        const client = answering({ reason: "running", sent: false });

        expect(await sendCommit(client, input)).toStrictEqual({ kind: "refused", reason: "running" });
    });

    it("is refused without a reason when the server gave none, and when it said sent with no call", async () => {
        const none = answering({ sent: false });
        const noCall = answering({ sent: true });

        expect(await sendCommit(none, input)).toStrictEqual({ kind: "refused" });
        expect(await sendCommit(noCall, input)).toStrictEqual({ kind: "refused" });
    });

    it("maps a refusal the server raised to its reason, and a failure with no answer to unreachable", async () => {
        const locked = failing({ code: "FORBIDDEN" });
        const outOfScope = failing({ data: { code: "HOST_START_OUT_OF_SCOPE" } });
        const limited = failing({ code: "TOO_MANY_REQUESTS" });
        const lost = failing(new Error("Network request failed"));

        expect(await sendCommit(locked, input)).toStrictEqual({ kind: "refused", reason: "locked" });
        expect(await sendCommit(outOfScope, input)).toStrictEqual({ kind: "refused", reason: "out_of_scope" });
        expect(await sendCommit(limited, input)).toStrictEqual({ kind: "refused", reason: "rate_limited" });
        expect(await sendCommit(lost, input)).toStrictEqual({ kind: "unreachable" });
    });
});

describe(stopCommit, () => {
    const call = { callId: "c1", threadId: "t1" };

    it("is queued when the server queued the stop, and over when the commit was already over", async () => {
        const queued = answering({ sent: true });
        const over = answering({ reason: "done", sent: false });

        expect(await stopCommit(queued, call)).toBe("queued");
        expect(await stopCommit(over, call)).toBe("over");
    });

    it("is refused when the server did not queue it, unpaired when the computer is no longer paired, and unreachable when no answer came", async () => {
        const busy = answering({ reason: "busy", sent: false });
        const unpaired = answering({ reason: "unpaired", sent: false });
        const lost = failing(new Error("offline"));

        expect(await stopCommit(busy, call)).toBe("refused");
        expect(await stopCommit(unpaired, call)).toBe("unpaired");
        expect(await stopCommit(lost, call)).toBe("unreachable");
    });
});

describe("the reads and the pull request", () => {
    it("asks the status of the call and opens the pull request with the title and text, and nothing else of the commit", async () => {
        const query = vi.fn().mockResolvedValue({ state: "running" });
        const action = vi.fn().mockResolvedValue({ url: "https://github.com/a/b/pull/1" });

        expect(await readCommitStatus(fake({ query }), { callId: "c1", threadId: "t1" })).toStrictEqual({ state: "running" });
        expect(query.mock.calls[0]?.[1]).toStrictEqual({ callId: "c1", threadId: "t1" });

        const opened = await openPullRequest(fake({ action }), { body: "Why.", callId: "c1", threadId: "t1", title: "Fix" });

        expect(opened).toStrictEqual({ url: "https://github.com/a/b/pull/1" });
        expect(action.mock.calls[0]?.[1]).toStrictEqual({ body: "Why.", callId: "c1", threadId: "t1", title: "Fix" });
    });
});
