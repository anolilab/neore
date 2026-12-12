/**
 * The `threads` trigger of the share card, with the builder, the database and the scheduler replaced by fakes (the way
 * `thread-search-triggers.test.ts` does it): what it schedules, when, and that it reads nothing for a chat with no card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import { CARD_ACTIVITY_DEBOUNCE_MS, shareCardTriggers, visibilityChanged } from "./share-card-triggers";
import { CLEANUP_RETRY } from "./thread-search-triggers";

type Handler = (context: unknown, event: unknown) => Promise<void>;

const { shareCardUpdate } = shareCardTriggers({ afterUpdate: (handler: Handler) => handler } as never) as unknown as { shareCardUpdate: Handler };

const NOW = 1_800_000_000_000;
const base = { shareCard: 0, title: "T", userId: "u1" };

const harness = () => {
    return { db: { patch: vi.fn(async () => undefined) }, scheduler: { runAfter: vi.fn(async () => "job") } };
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("shareCardTriggers", () => {
    it.each([
        ["no card", { title: "New", userId: "u1" }, { title: "Old", userId: "u1" }],
        ["no owner", { shareCard: 0, title: "New" }, { shareCard: 0, title: "Old" }],
        ["nothing a card shows", { ...base, summary: "x" }, { ...base }],
    ])("schedules nothing for a chat with %s", async (_name, doc, previous) => {
        const context = harness();

        await shareCardUpdate(context, { doc, id: "t1", previous });

        expect(context.scheduler.runAfter).not.toHaveBeenCalled();
        expect(context.db.patch).not.toHaveBeenCalled();
    });

    it.each([
        ["a rename", { title: "New" }],
        ["a lock", { lockedAt: NOW }],
        ["a trash", { deleted: true }],
        ["a hard delete begun", { deletingAt: NOW }],
        ["a temporary flip", { isTemporary: true }],
    ])("runs the job at once on %s, on the owner's shard, without touching the stamp", async (_name, change) => {
        const context = harness();

        await shareCardUpdate(context, { doc: { ...base, ...change }, id: "t1", previous: base });

        expect(context.scheduler.runAfter).toHaveBeenCalledExactlyOnceWith(
            0,
            internal.agent.share_card_jobs.syncShareCard,
            { threadId: "t1" },
            { retry: CLEANUP_RETRY, shardKey: "u1" },
        );
        expect(context.db.patch).not.toHaveBeenCalled();
    });

    it("fails the write when a state flip's job cannot be scheduled, since a card that kept a title would show it", async () => {
        const context = { db: { patch: vi.fn() }, scheduler: { runAfter: vi.fn().mockRejectedValue(new Error("scheduler down")) } };

        await expect(shareCardUpdate(context, { doc: { ...base, isTemporary: true }, id: "t1", previous: base })).rejects.toThrow("scheduler down");
    });

    it("debounces a reply: one delayed job per window, its due time kept on the thread, none while it waits", async () => {
        const context = harness();

        await shareCardUpdate(context, { doc: { ...base, lastReplyAt: 1 }, id: "t1", previous: base });

        expect(context.scheduler.runAfter).toHaveBeenCalledExactlyOnceWith(
            CARD_ACTIVITY_DEBOUNCE_MS,
            internal.agent.share_card_jobs.syncShareCard,
            { threadId: "t1" },
            { retry: CLEANUP_RETRY, shardKey: "u1" },
        );
        expect(context.db.patch).toHaveBeenCalledExactlyOnceWith("threads", "t1", { shareCard: NOW + CARD_ACTIVITY_DEBOUNCE_MS });

        // A second reply while the job waits: the job reads the thread when it runs, so nothing more is scheduled.
        const waiting = harness();

        await shareCardUpdate(waiting, {
            doc: { ...base, lastReplyAt: 2, shareCard: NOW + CARD_ACTIVITY_DEBOUNCE_MS },
            id: "t1",
            previous: { ...base, lastReplyAt: 1 },
        });
        expect(waiting.scheduler.runAfter).not.toHaveBeenCalled();

        // Past its due time (a lost job): the next reply schedules again.
        vi.setSystemTime(NOW + CARD_ACTIVITY_DEBOUNCE_MS + 1);

        const lapsed = harness();

        await shareCardUpdate(lapsed, {
            doc: { ...base, lastReplyAt: 3, shareCard: NOW + CARD_ACTIVITY_DEBOUNCE_MS },
            id: "t1",
            previous: { ...base, lastReplyAt: 2 },
        });
        expect(lapsed.scheduler.runAfter).toHaveBeenCalledOnce();
    });

    it("counts an updatedAt move as activity for a chat with no reply only, through the same debounce", async () => {
        const unreplied = harness();

        await shareCardUpdate(unreplied, { doc: { ...base, updatedAt: 2 }, id: "t1", previous: { ...base, updatedAt: 1 } });

        expect(unreplied.scheduler.runAfter).toHaveBeenCalledExactlyOnceWith(
            CARD_ACTIVITY_DEBOUNCE_MS,
            internal.agent.share_card_jobs.syncShareCard,
            { threadId: "t1" },
            { retry: CLEANUP_RETRY, shardKey: "u1" },
        );
        expect(unreplied.db.patch).toHaveBeenCalledExactlyOnceWith("threads", "t1", { shareCard: NOW + CARD_ACTIVITY_DEBOUNCE_MS });

        // A chat that has a reply shows that, so a touch of its row schedules nothing.
        const replied = harness();

        await shareCardUpdate(replied, { doc: { ...base, lastReplyAt: 5, updatedAt: 2 }, id: "t1", previous: { ...base, lastReplyAt: 5, updatedAt: 1 } });
        expect(replied.scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("keeps the chat's write when a reply's schedule fails, and sets no stamp that would block the next reply", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const context = { db: { patch: vi.fn() }, scheduler: { runAfter: vi.fn().mockRejectedValue(new Error("scheduler down")) } };

        await expect(shareCardUpdate(context, { doc: { ...base, lastReplyAt: 1 }, id: "t1", previous: base })).resolves.toBeUndefined();

        expect(context.db.patch).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it("tells a lock from a lock removed, by presence rather than by value", () => {
        expect(visibilityChanged({ lockedAt: null }, { lockedAt: undefined })).toBe(false);
        expect(visibilityChanged({}, { lockedAt: 5 })).toBe(true);
    });
});
