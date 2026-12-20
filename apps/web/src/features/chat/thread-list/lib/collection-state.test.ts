import { describe, expect, it } from "vitest";

import type { BranchNode } from "../types";
import { collectionSummaryOf, memberStatesOf, sortCollectionMembers } from "./collection-state";

const NOW = 1_000_000;

const node = (threadId: string, overrides: Partial<BranchNode> = {}): BranchNode => {
    return { branchPoint: 0, branchType: "branch", children: [], createdAt: 1, depth: 0, status: "active", threadId, title: threadId, ...overrides };
};

const options = { now: NOW, openThreadId: undefined, showStatus: true };

describe(memberStatesOf, () => {
    it("reads a chat as its row shows it: running beats a question, a question beats a failure", () => {
        expect(memberStatesOf(node("a", { awaitingInput: "question", status: "running" }), options)).toEqual(["working"]);
        expect(memberStatesOf(node("a", { awaitingInput: "approval" }), options)).toEqual(["needsYou"]);
        expect(memberStatesOf(node("a", { awaitingInput: "approval", status: "error" }), options)).toEqual(["needsYou"]);
        expect(memberStatesOf(node("a", { status: "error" }), options)).toEqual(["failed"]);
    });

    it("counts a reply nobody has seen as unread, unless the chat is open", () => {
        const unseen = node("a", { lastReplyAt: 10, lastViewedAt: 5 });

        expect(memberStatesOf(unseen, options)).toEqual(["unread"]);
        expect(memberStatesOf(unseen, { ...options, openThreadId: "a" })).toEqual(["idle"]);
        expect(memberStatesOf(node("a", { lastReplyAt: 10, lastViewedAt: 10 }), options)).toEqual(["idle"]);
    });

    it("counts an archived or snoozed chat, and what is under it, as none, until the snooze ends", () => {
        const asking = { awaitingInput: "question" as const, children: [node("c", { status: "running" })] };

        expect(memberStatesOf(node("a", { ...asking, status: "archived" }), options)).toEqual(["none"]);
        expect(memberStatesOf(node("a", { ...asking, snoozedUntil: NOW + 1 }), options)).toEqual(["none"]);
        expect(memberStatesOf(node("a", { ...asking, snoozedUntil: NOW }), options)).toEqual(["needsYou", "working"]);
    });

    it("counts a locked chat as idle, whatever its row says", () => {
        expect(memberStatesOf(node("a", { awaitingInput: "question", lockedAt: 5 }), options)).toEqual(["idle"]);
    });

    it("reads the loaded descendants too, so a running continuation makes its root working", () => {
        const root = node("a", { children: [node("b", { depth: 1, status: "running" })] });

        expect(memberStatesOf(root, options)).toEqual(["idle", "working"]);
    });

    it("shows no state at all for the stored copy", () => {
        expect(memberStatesOf(node("a", { awaitingInput: "question" }), { ...options, showStatus: false })).toEqual([]);
    });
});

describe(collectionSummaryOf, () => {
    const collection = { _id: "c1", color: "blue" as const, createdAt: 1, name: "Release", updatedAt: 1 };

    it("takes the most urgent state and counts the chats waiting on the person", () => {
        const members = [node("a", { awaitingInput: "question" }), node("b", { status: "running" }), node("c", { awaitingInput: "approval" })];

        expect(collectionSummaryOf(collection, members, 0, options)).toMatchObject({ status: "needsYou", waiting: 2 });
    });

    it("says nothing of status while the list is the stored copy", () => {
        const summary = collectionSummaryOf(collection, [node("a", { awaitingInput: "question" })], 0, { ...options, showStatus: false });

        expect(summary.status).toBeUndefined();
        expect(summary.waiting).toBeUndefined();
    });

    it("keeps the collection's own pin and the archived count", () => {
        expect(collectionSummaryOf({ ...collection, pinnedAt: 7 }, [], 3, options)).toMatchObject({ archivedCount: 3, id: "c1", pinnedAt: 7, status: "none" });
    });
});

describe(sortCollectionMembers, () => {
    it("lists pinned chats first, then the newest activity, and a snoozed chat last", () => {
        const members = [
            node("old", { lastReplyAt: 10 }),
            node("snoozed", { lastReplyAt: 900, snoozedUntil: NOW + 5 }),
            node("new", { lastReplyAt: 500 }),
            node("pinned", { isPinned: true, lastReplyAt: 1 }),
        ];

        expect(sortCollectionMembers(members, NOW).map((member) => member.threadId)).toEqual(["pinned", "new", "old", "snoozed"]);
    });
});
