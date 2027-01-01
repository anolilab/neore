import type { PullRequestSummary, QueueFact } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import { ageOf, buildQueue, keyOf, startOfNextDay } from "./queue";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 5, 12);

const pr = (number: number, patch: Partial<PullRequestSummary> = {}): PullRequestSummary => {
    return {
        authorLogin: "jonas-b",
        commentCount: 0,
        createdAt: NOW - 3 * DAY,
        draft: false,
        labels: [],
        number,
        repository: "example/shop",
        title: `Title ${String(number)}`,
        updatedAt: NOW - DAY,
        url: `https://example.test/${String(number)}`,
        ...patch,
    };
};

const fact = (number: number, patch: Partial<QueueFact> = {}): QueueFact => {
    return {
        askedAt: null,
        changedFiles: 4,
        checks: "unknown",
        decision: null,
        mergeState: "unknown",
        number,
        ownVerdict: null,
        repository: "example/shop",
        ...patch,
    };
};

const kinds = (queue: ReturnType<typeof buildQueue>) => queue.queue.map((entry) => `${String(entry.number)}:${entry.reason.kind}`);

describe("buildQueue", () => {
    it("puts what waits for the person first, longest wait first, by the time they were asked when every one says it", () => {
        const queue = buildQueue({
            facts: [fact(1, { askedAt: NOW - DAY }), fact(2, { askedAt: NOW - 2 * DAY })],
            now: NOW,
            sections: { needsMyReview: [pr(1, { createdAt: NOW - 9 * DAY }), pr(2, { createdAt: NOW - 5 * DAY })] },
            skips: [],
        });

        expect(kinds(queue)).toEqual(["2:waited", "1:waited"]);
        expect(queue.queue[0]?.reason.ms).toBe(2 * DAY);
        expect(queue.why).toBe("waitedLongest");
    });

    it("compares how long they are open when one of them has no time of the request, and says so", () => {
        const queue = buildQueue({
            facts: [fact(1, { askedAt: NOW - DAY }), fact(2)],
            now: NOW,
            sections: { needsMyReview: [pr(1, { createdAt: NOW - 5 * DAY }), pr(2, { createdAt: NOW - 9 * DAY })] },
            skips: [],
        });

        expect(kinds(queue)).toEqual(["2:asked", "1:waited"]);
        expect(queue.why).toBe("openLongest");
    });

    it("without facts every review is 'asked', ordered by age, and own ones stand apart as not known, never as waiting for others", () => {
        const queue = buildQueue({
            now: NOW,
            sections: { mine: [pr(7)], needsMyReview: [pr(1, { createdAt: NOW - DAY }), pr(2)] },
            skips: [],
        });

        expect(kinds(queue)).toEqual(["2:asked", "1:asked"]);
        expect(queue.unknown.map((entry) => `${String(entry.number)}:${entry.reason.kind}`)).toEqual(["7:ownOpen"]);
        expect(queue.unknown[0]?.files).toBeNull();
        expect(queue.wait).toEqual([]);
    });

    it("says new commits when an earlier request for changes was not for the head", () => {
        const queue = buildQueue({
            facts: [fact(1, { ownVerdict: { isForHead: false, state: "changes_requested" } })],
            now: NOW,
            sections: { needsMyReview: [pr(1)] },
            skips: [],
        });

        expect(kinds(queue)).toEqual(["1:newCommits"]);
    });

    it.each([
        ["checks fail", { checks: "failing" as const }, "failing"],
        ["changes were asked for", { decision: "changes_requested" as const }, "changesAsked"],
        ["it conflicts", { mergeState: "conflicting" as const }, "conflicts"],
    ])("own: %s is one the person can move", (_name, patch, kind) => {
        const queue = buildQueue({ facts: [fact(5, patch)], now: NOW, sections: { mine: [pr(5)] }, skips: [] });

        expect(kinds(queue)).toEqual([`5:${kind}`]);
    });

    it("orders movable ones failing, changes asked, conflicts; then approved, clear ones before the unknown", () => {
        const queue = buildQueue({
            facts: [
                fact(1, { mergeState: "conflicting" }),
                fact(2, { decision: "changes_requested" }),
                fact(3, { checks: "failing" }),
                fact(4, { checks: "unknown", decision: "approved" }),
                fact(5, { checks: "passing", decision: "approved", mergeState: "clean" }),
                fact(6, { checks: "none", decision: "approved", mergeState: "clean" }),
            ],
            now: NOW,
            sections: { mine: [1, 2, 3, 4, 5, 6].map((number) => pr(number)) },
            skips: [],
        });

        expect(kinds(queue)).toEqual(["3:failing", "2:changesAsked", "1:conflicts", "5:approvedClear", "6:approvedClear", "4:approvedUnknown"]);
        expect(queue.why).toBe("movable");
    });

    it.each([
        ["nothing is in its way", { checks: "passing" as const, mergeState: "clean" as const }, ["1:clear"], "clear"],
        ["the host does not say that it merges", { checks: "passing" as const, mergeState: "unknown" as const }, [], null],
    ])("own, in a repository that asks for no review: %s", (_name, patch, expected, why) => {
        const queue = buildQueue({ facts: [fact(1, { decision: null, ...patch })], now: NOW, sections: { mine: [pr(1)] }, skips: [] });

        expect(kinds(queue)).toEqual(expected);
        expect(queue.why).toBe(why);
    });

    it("keeps an approved one with checks pending or a blocked branch out of the queue, as open", () => {
        const queue = buildQueue({
            facts: [
                fact(1, { checks: "pending", decision: "approved", mergeState: "clean" }),
                fact(2, { checks: "passing", decision: "approved", mergeState: "blocked" }),
            ],
            now: NOW,
            sections: { mine: [pr(1), pr(2)] },
            skips: [],
        });

        expect(queue.queue).toEqual([]);
        expect(queue.wait.map((entry) => entry.reason.kind)).toEqual(["ownOpen", "ownOpen"]);
    });

    it("without facts, the ready-to-merge ones are approved with the rest not known, the others are not known", () => {
        const queue = buildQueue({ now: NOW, sections: { mine: [pr(1), pr(2)], readyToMerge: [pr(2)] }, skips: [] });

        expect(kinds(queue)).toEqual(["2:approvedUnknown"]);
        expect(queue.unknown.map((entry) => entry.number)).toEqual([1]);
        expect(queue.wait).toEqual([]);
        expect(queue.why).toBe("approved");
    });

    it("puts drafts in the rest, after the others, marked as drafts", () => {
        const queue = buildQueue({ now: NOW, sections: { drafts: [pr(9, { draft: true, createdAt: NOW - 9 * DAY })], mine: [pr(1)] }, skips: [] });

        expect(queue.wait.map((entry) => `${String(entry.number)}:${entry.reason.kind}`)).toEqual(["9:draft"]);
        expect(queue.unknown.map((entry) => entry.number)).toEqual([1]);
    });

    it("lists a pull request once, whatever the case of its repository, and takes skips by that key", () => {
        const queue = buildQueue({
            now: NOW,
            sections: { mine: [pr(1, { repository: "Example/Shop" })], needsMyReview: [pr(1), pr(2)] },
            skips: [{ number: 2, repository: "example/shop", until: NOW + DAY }],
        });

        expect(queue.queue.map((entry) => entry.number)).toEqual([1]);
        expect(queue.skipped.map((entry) => entry.number)).toEqual([2]);
    });

    it("ignores a skip that has run out", () => {
        const queue = buildQueue({ now: NOW, sections: { needsMyReview: [pr(2)] }, skips: [{ number: 2, repository: "example/shop", until: NOW - 1 }] });

        expect(queue.queue).toHaveLength(1);
        expect(queue.skipped).toHaveLength(0);
    });

    it("keeps the pinned one first and says it was kept, not that it waited longest", () => {
        const sections = { needsMyReview: [pr(1, { createdAt: NOW - DAY }), pr(2, { createdAt: NOW - 9 * DAY })] };
        const queue = buildQueue({ now: NOW, pinned: keyOf("example/shop", 1), sections, skips: [] });

        expect(queue.queue.map((entry) => entry.number)).toEqual([1, 2]);
        expect(queue.why).toBe("kept");
        expect(buildQueue({ now: NOW, pinned: keyOf("example/shop", 2), sections, skips: [] }).why).toBe("openLongest");
        expect(buildQueue({ now: NOW, pinned: "example/shop#99", sections, skips: [] }).why).toBe("openLongest");
    });

    it("is empty without anything to do", () => {
        expect(buildQueue({ now: NOW, sections: {}, skips: [] })).toEqual({ queue: [], skipped: [], unknown: [], wait: [], why: null });
    });
});

describe("times", () => {
    it("measures in whole days or hours, under an hour as zero hours", () => {
        expect(ageOf(2 * DAY + 5)).toEqual({ count: 2, unit: "days" });
        expect(ageOf(5 * 3_600_000)).toEqual({ count: 5, unit: "hours" });
        expect(ageOf(60_000)).toEqual({ count: 0, unit: "hours" });
    });

    it("ends a skip at the next local midnight", () => {
        const end = new Date(startOfNextDay(new Date(2026, 10, 5, 23, 59).getTime()));

        expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2026, 10, 6, 0, 0]);
    });
});
