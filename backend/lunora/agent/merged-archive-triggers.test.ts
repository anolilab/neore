/**
 * The `threads` trigger of the merged-chat archive, with the builder and the scheduler replaced by fakes (the way
 * `share-card-triggers.test.ts` does it): which status changes end a reply, what it schedules, and that a refused schedule
 * never fails the write. `auto-archive-merged.test.ts` runs it against the real writers.
 */
import type { Infer } from "lunorash/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import { endsReply, mergedArchiveTriggers } from "./merged-archive-triggers";
import type { vThreadStatus } from "./validators";

type Status = Infer<typeof vThreadStatus>;
type Handler = (context: unknown, event: unknown) => Promise<void>;

const { mergedArchiveReplyEnd } = mergedArchiveTriggers({ afterUpdate: (handler: Handler) => handler } as never) as unknown as {
    mergedArchiveReplyEnd: Handler;
};

/** For each status before a write, the statuses after it that end a reply. A `Record`, so a new status is listed. */
const ENDS_REPLY: Record<Status, Status[]> = {
    abort: ["active", "error"],
    active: [],
    archived: [],
    error: [],
    finish: ["active", "error"],
    running: ["active", "error"],
};

const STATUSES = Object.keys(ENDS_REPLY) as Status[];
const PAIRS = STATUSES.flatMap((previous) => STATUSES.map((next) => [previous, next] as const));

const ended = { doc: { mergeOwed: true, status: "active", userId: "u1" }, id: "t1", previous: { mergeOwed: true, status: "running", userId: "u1" } };

afterEach(() => {
    vi.restoreAllMocks();
});

describe("endsReply", () => {
    it.each(PAIRS)("decides %s -> %s by the status alone", (previous, next) => {
        expect(endsReply({ status: previous }, { status: next })).toBe(ENDS_REPLY[previous].includes(next));
    });

    it.each(PAIRS)("counts a recorded reply at rest: %s -> %s", (previous, next) => {
        const atRest = next === "active" || next === "error";

        expect(endsReply({ lastReplyAt: 1, status: previous }, { lastReplyAt: 2, status: next })).toBe(atRest);
    });
});

describe("mergedArchiveTriggers", () => {
    it("schedules the attempt on the owner's shard", async () => {
        const context = { scheduler: { runAfter: vi.fn(async () => "job") } };

        await mergedArchiveReplyEnd(context, ended);

        expect(context.scheduler.runAfter).toHaveBeenCalledExactlyOnceWith(
            0,
            internal.agent.auto_archive.archiveOwedMergesAfterReply,
            { threadId: "t1" },
            { shardKey: "u1" },
        );
    });

    it("schedules the attempt once when the owner reads the reply of a chat at rest", async () => {
        const context = { scheduler: { runAfter: vi.fn(async () => "job") } };
        const unread = { lastReplyAt: 2, lastViewedAt: 1, mergeOwed: true, status: "active", userId: "u1" };
        const read = { ...unread, lastViewedAt: 3 };

        await mergedArchiveReplyEnd(context, { doc: read, id: "t1", previous: unread });
        await mergedArchiveReplyEnd(context, { doc: { ...read, lastViewedAt: 4 }, id: "t1", previous: read });
        // Marked as unread, and read while the next reply runs: that one's end tries again.
        await mergedArchiveReplyEnd(context, { doc: unread, id: "t1", previous: read });
        await mergedArchiveReplyEnd(context, { doc: { ...read, status: "running" }, id: "t1", previous: { ...unread, status: "running" } });

        expect(context.scheduler.runAfter).toHaveBeenCalledOnce();
    });

    it.each([
        ["owes no merge", { mergeOwed: false }],
        ["has no owner", { userId: undefined }],
        ["is still running", { status: "running" }],
    ])("schedules nothing for a chat that %s", async (_name, change) => {
        const context = { scheduler: { runAfter: vi.fn(async () => "job") } };

        await mergedArchiveReplyEnd(context, { ...ended, doc: { ...ended.doc, ...change } });

        expect(context.scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("logs a refused schedule and lets the write through", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const context = {
            scheduler: {
                runAfter: vi.fn(async () => {
                    throw new Error("no scheduler");
                }),
            },
        };

        await expect(mergedArchiveReplyEnd(context, ended)).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledOnce();
    });
});
