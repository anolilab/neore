import { SNOOZE_NO_END } from "@neore/client-runtime";
import { describe, expect, it } from "vitest";

import type { BranchNode } from "../types";
import { nextSnoozeWake, partitionDerivedSections } from "./derived-sections";

const NOW = 1_000_000;
const SINCE = 500_000;
const REVIEW = { since: SINCE };

const node = (threadId: string, extra: Partial<BranchNode> = {}): BranchNode => {
    return { branchPoint: 0, branchType: "branch", children: [], createdAt: 1, depth: 0, status: "active", threadId, title: threadId, ...extra };
};

const ids = (threads: BranchNode[]) => threads.map((thread) => thread.threadId);

describe("partitionDerivedSections", () => {
    it("puts waiting threads in needsYou and running ones in working, newest activity first", () => {
        const result = partitionDerivedSections(
            [
                node("a", { awaitingInput: "question", lastReplyAt: 10 }),
                node("b", { awaitingInput: "approval", lastReplyAt: 20 }),
                node("c", { status: "running", lastUserMessageAt: 5 }),
                node("d", { status: "running", lastUserMessageAt: 9 }),
                node("e"),
            ],
            NOW,
            REVIEW,
        );

        expect(ids(result.needsYou)).toEqual(["b", "a"]);
        expect(ids(result.working)).toEqual(["d", "c"]);
        expect(ids(result.rest)).toEqual(["e"]);
        expect(result.snoozed).toEqual([]);
    });

    it("lets running win over waiting, since the row shows it streaming", () => {
        const result = partitionDerivedSections([node("a", { awaitingInput: "approval", status: "running" })], NOW, REVIEW);

        expect(ids(result.working)).toEqual(["a"]);
        expect(result.needsYou).toEqual([]);
    });

    it("keeps pinned threads out of needsYou and working", () => {
        const result = partitionDerivedSections(
            [node("a", { awaitingInput: "question", isPinned: true }), node("b", { isPinned: true, status: "running" })],
            NOW,
            REVIEW,
        );

        expect(ids(result.rest)).toEqual(["a", "b"]);
        expect(result.needsYou).toEqual([]);
        expect(result.working).toEqual([]);
    });

    it("moves a snoozed thread out of every other section, waking soonest first", () => {
        const result = partitionDerivedSections(
            [
                node("a", { awaitingInput: "question", snoozedUntil: NOW + 20 }),
                node("b", { isPinned: true, snoozedUntil: NOW + 10 }),
                node("c", { snoozedUntil: NOW + 30, status: "running" }),
            ],
            NOW,
            REVIEW,
        );

        expect(ids(result.snoozed)).toEqual(["b", "a", "c"]);
        expect(result.rest).toEqual([]);
    });

    it("puts a finished thread with an unopened reply in toReview, newest first, and leaves read ones where they are", () => {
        const result = partitionDerivedSections(
            [
                node("older", { lastReplyAt: SINCE + 1 }),
                node("newer", { lastReplyAt: SINCE + 9, lastViewedAt: SINCE + 2 }),
                node("read", { lastReplyAt: SINCE + 5, lastViewedAt: SINCE + 6 }),
                node("never-answered"),
            ],
            NOW,
            REVIEW,
        );

        expect(ids(result.toReview)).toEqual(["newer", "older"]);
        expect(ids(result.rest)).toEqual(["read", "never-answered"]);
    });

    it("leaves an unread reply from before the cutoff, and a pinned one, in their own group", () => {
        const result = partitionDerivedSections(
            [node("old", { lastReplyAt: SINCE - 1 }), node("pinned", { isPinned: true, lastReplyAt: SINCE + 1 })],
            NOW,
            REVIEW,
        );

        expect(result.toReview).toEqual([]);
        expect(ids(result.rest)).toEqual(["old", "pinned"]);
    });

    it("lets waiting, running and snoozed win over unread", () => {
        const lastReplyAt = SINCE + 1;
        const result = partitionDerivedSections(
            [
                node("waiting", { awaitingInput: "question", lastReplyAt }),
                node("running", { lastReplyAt, status: "running" }),
                node("snoozed", { lastReplyAt, snoozedUntil: NOW + 1 }),
            ],
            NOW,
            REVIEW,
        );

        expect(result.toReview).toEqual([]);
    });

    it("never asks to review a reply that arrives in the open thread, and holds the one that was unread when it was opened", () => {
        const open = node("open", { lastReplyAt: SINCE + 5 });
        const read = { ...open, lastViewedAt: SINCE + 6 };
        const answeredAgain = { ...open, lastReplyAt: SINCE + 9, lastViewedAt: SINCE + 6 };
        const reading = { openThreadId: "open", since: SINCE };

        expect(partitionDerivedSections([open], NOW, reading).toReview).toEqual([]);
        expect(ids(partitionDerivedSections([read], NOW, { ...reading, heldReplyAt: SINCE + 5 }).toReview)).toEqual(["open"]);
        expect(partitionDerivedSections([answeredAgain], NOW, { ...reading, heldReplyAt: SINCE + 5 }).toReview).toEqual([]);
    });

    it("keeps an idle chat with an unread reply under To review, and settles it once it was read or the reply is old", () => {
        const day = 24 * 60 * 60 * 1000;
        const now = 100 * day;
        const lastReplyAt = now - 4 * day;
        const unread = node("a", { lastReplyAt, scheduled: false });
        const sections = (thread: BranchNode, since: number) => partitionDerivedSections([thread], now, { since }, 3);

        expect(ids(sections(unread, now - 7 * day).toReview)).toEqual(["a"]);
        expect(ids(sections({ ...unread, lastViewedAt: lastReplyAt + 1 }, now - 7 * day).settled)).toEqual(["a"]);
        expect(ids(sections(unread, now - 2 * day).settled)).toEqual(["a"]);
        // Off unless the person chose a number of days.
        expect(partitionDerivedSections([{ ...unread, lastViewedAt: lastReplyAt + 1 }], now, { since: now - 7 * day }).settled).toEqual([]);
    });

    it("treats an elapsed snooze as no snooze", () => {
        const result = partitionDerivedSections([node("a", { snoozedUntil: NOW }), node("b", { snoozedUntil: NOW - 1 })], NOW, REVIEW);

        expect(result.snoozed).toEqual([]);
        expect(ids(result.rest)).toEqual(["a", "b"]);
    });
});

describe("a command that waits for the person", () => {
    it("puts a running chat under Needs you until the command must have ended, and wakes the list then", () => {
        const waiting = node("a", { inputNeededUntil: NOW + 5, status: "running" });

        expect(ids(partitionDerivedSections([waiting], NOW, REVIEW).needsYou)).toEqual(["a"]);
        expect(ids(partitionDerivedSections([waiting], NOW + 5, REVIEW).working)).toEqual(["a"]);
        expect(nextSnoozeWake([waiting, { snoozedUntil: NOW + 50 }], NOW)).toBe(NOW + 5);
    });
});

describe("nextSnoozeWake", () => {
    it("is the earliest pending snooze", () => {
        expect(nextSnoozeWake([{ snoozedUntil: NOW + 50 }, { snoozedUntil: NOW + 5 }, { snoozedUntil: NOW - 5 }, {}], NOW)).toBe(NOW + 5);
    });

    it("is undefined when every snooze is one with no end, which needs no timer", () => {
        expect(nextSnoozeWake([{ snoozedUntil: SNOOZE_NO_END }, {}], NOW)).toBeUndefined();
        expect(nextSnoozeWake([{ snoozedUntil: SNOOZE_NO_END }, { snoozedUntil: NOW + 5 }], NOW)).toBe(NOW + 5);
    });

    it("is undefined when nothing is snoozed", () => {
        expect(nextSnoozeWake([{ snoozedUntil: NOW - 5 }, {}], NOW)).toBeUndefined();
    });
});
