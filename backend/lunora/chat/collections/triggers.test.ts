/**
 * Filing a chat in a collection (or taking it out) is a patch of `threads.collectionId` alone. None of the `threads` update triggers
 * may act on it: no search sync, no share-card job, no skill-index reconcile. The triggers run in the writing mutation, so a stray
 * one would cost every member of a collection a job.
 */
import { describe, expect, it, vi } from "vitest";

import { shareCardTriggers } from "../../agent/share-card-triggers";
import { threadSearchTriggers } from "../../agent/thread-search-triggers";
import { groupSkillIndexTriggers } from "../group/skill-index";

const NO_WORK = /must do no work/u;

type Handler = (context: unknown, event: unknown) => Promise<void>;

const builder = {
    afterDelete: (handler: Handler) => handler,
    afterInsert: (handler: Handler) => handler,
    afterUpdate: (handler: Handler) => handler,
} as never;

const search = threadSearchTriggers(builder) as unknown as { threadSearchUpdate: Handler };
const card = shareCardTriggers(builder) as unknown as { shareCardUpdate: Handler };
const skills = groupSkillIndexTriggers(builder) as unknown as { groupSkillIndexUpdate: Handler };

/** A chat that has everything the triggers look at: a vector, a share card, a group of skills. */
const row = {
    groupChat: { participants: [{ skillId: "skill-1" }] },
    lastReplyAt: 50,
    shareCard: 10,
    status: "active",
    summary: "A summary",
    summaryVectorId: "s1",
    title: "Hello",
    titleVectorId: "v1",
    updatedAt: 100,
    userId: "u1",
    userTurnCount: 4,
};

/** A context that fails the test on any scheduled job or database read. */
const quietContext = () => {
    const refuse = () => {
        throw new Error("a collection-only patch must do no work");
    };

    return {
        db: new Proxy({}, { get: refuse }),
        scheduler: { runAfter: vi.fn(refuse) },
    };
};

describe("the control: the same fakes do notice a change the triggers act on", () => {
    const renamed = { doc: { ...row, title: "Renamed" }, id: "t1", previous: row };

    it("a rename schedules a search sync and a share-card job", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const searched = quietContext();

        // The search sync's failure to schedule is logged, not thrown, so the control looks at the scheduler itself.
        await search.threadSearchUpdate(searched, renamed);
        expect(searched.scheduler.runAfter).toHaveBeenCalled();
        await expect(card.shareCardUpdate(quietContext(), renamed)).rejects.toThrow(NO_WORK);

        warn.mockRestore();
    });
});

describe.each([
    ["filing a chat", undefined, "c1"],
    ["moving a chat", "c1", "c2"],
    ["taking a chat out", "c1", undefined],
])("%s", (_name, before, after) => {
    const event = {
        doc: { ...row, ...(after !== undefined && { collectionId: after }) },
        id: "t1",
        previous: { ...row, ...(before !== undefined && { collectionId: before }) },
    };

    it("schedules no search sync and no vector flag", async () => {
        const context = quietContext();

        await search.threadSearchUpdate(context, event);

        expect(context.scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("schedules no share-card job", async () => {
        const context = quietContext();

        await card.shareCardUpdate(context, event);

        expect(context.scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("reconciles no skill index", async () => {
        await expect(skills.groupSkillIndexUpdate(quietContext(), event)).resolves.toBeUndefined();
    });
});
