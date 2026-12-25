import { describe, expect, it } from "vitest";

import type { ThreadRow } from "@/offline/types";

import { memberStateOf, summarizeCollection } from "./status";

const NOW = 1000;

const row = (overrides: Partial<ThreadRow> = {}): ThreadRow => {
    return { id: "t", status: "finish", syncedAt: NOW, title: "Chat", updatedAt: 1, ...overrides };
};

describe("memberStateOf", () => {
    it.each([
        ["an idle chat", {}, "idle"],
        ["a running chat", { status: "running" }, "working"],
        ["a running chat that also asks", { awaitingInput: "question", status: "running" }, "working"],
        ["a running chat whose command waits for the person", { inputNeededUntil: NOW + 1, status: "running" }, "needsYou"],
        ["a running chat whose command's time is up", { inputNeededUntil: NOW, status: "running" }, "working"],
        ["a locked chat whose command waits", { inputNeededUntil: NOW + 1, isLocked: true }, "idle"],
        ["a chat that asks", { awaitingInput: "approval" }, "needsYou"],
        ["a failed chat", { status: "error" }, "failed"],
        ["a failed chat that asks", { awaitingInput: "question", status: "error" }, "needsYou"],
        ["an unseen reply", { lastReplyAt: 5, lastViewedAt: 2 }, "unread"],
        ["a reply that was seen", { lastReplyAt: 5, lastViewedAt: 5 }, "idle"],
        ["a reply never viewed", { lastReplyAt: 5 }, "unread"],
        ["an archived chat", { awaitingInput: "question", status: "archived" }, "none"],
        ["a snoozed chat that asks", { awaitingInput: "question", snoozedUntil: NOW + 1 }, "none"],
        ["a chat whose snooze ended", { awaitingInput: "question", snoozedUntil: NOW }, "needsYou"],
        ["a locked chat that its stub says is running and asking", { awaitingInput: "question", isLocked: true, status: "running" }, "idle"],
    ] as const)("reads %s as %s", (_name, overrides, expected) => {
        expect(memberStateOf(row(overrides as Partial<ThreadRow>), NOW)).toBe(expected);
    });
});

describe("summarizeCollection", () => {
    it("takes the most urgent member and counts those waiting for the person", () => {
        const summary = summarizeCollection(
            [row({ id: "a", status: "running" }), row({ awaitingInput: "question", id: "b" }), row({ awaitingInput: "approval", id: "c" }), row({ id: "d", status: "error" })],
            NOW,
            true,
        );

        expect(summary).toEqual({ archivedCount: 0, shownCount: 4, status: "needsYou", waiting: 2 });
    });

    it("counts archived members apart and lets them raise nothing", () => {
        const summary = summarizeCollection([row({ awaitingInput: "question", id: "a", status: "archived" }), row({ id: "b" })], NOW, true);

        expect(summary).toEqual({ archivedCount: 1, shownCount: 1, status: "idle", waiting: 0 });
    });

    it("shows no status while the list is the saved copy", () => {
        const summary = summarizeCollection([row({ awaitingInput: "question", id: "a" })], NOW, false);

        expect(summary).toEqual({ archivedCount: 0, shownCount: 1 });
    });

    it("is `none` when nothing is shown", () => {
        expect(summarizeCollection([], NOW, true)).toEqual({ archivedCount: 0, shownCount: 0, status: "none", waiting: 0 });
    });
});
