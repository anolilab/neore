import { describe, expect, it } from "vitest";

import { recentChats, switchStepOf, withVisit } from "./recent-chats";

const ids = (chats: { threadId: string }[]): string[] => chats.map((chat) => chat.threadId);
const none = new Map<string, never>();

describe("recentChats", () => {
    const listed = [
        { _id: "old", lastReplyAt: 1, title: "Old" },
        { _id: "new", lastReplyAt: 9, title: "New" },
        { _id: "mid", lastReplyAt: 5, title: "Mid" },
    ];

    it("puts the open chat first, then the visits, then the rest by activity", () => {
        expect(ids(recentChats(["old", "mid"], listed, none, "mid"))).toEqual(["mid", "old", "new"]);
    });

    it("lists the sidebar's chats by activity before anything was visited, as after a reload", () => {
        expect(ids(recentChats([], listed, none, undefined))).toEqual(["new", "mid", "old"]);
    });

    it("keeps a visited chat the list does not hold, and drops one that is gone or archived", () => {
        const offList = new Map([["shared", { _id: "shared", title: "From Ada" }]]);
        const withArchived = [...listed, { _id: "done", status: "archived", title: "Done" }];

        expect(ids(recentChats(["shared", "gone", "done"], withArchived, offList, undefined))).toEqual(["shared", "new", "mid", "old"]);
    });

    it("never carries a locked chat's title", () => {
        expect(recentChats([], [{ _id: "a", lockedAt: 4, title: "Salary review" }], none, undefined)).toEqual([
            { isLocked: true, threadId: "a", title: undefined },
        ]);
    });
});

describe("withVisit", () => {
    it("moves a chat visited again to the front", () => {
        expect(withVisit(["a", "b"], "b")).toEqual(["b", "a"]);
    });
});

describe("switchStepOf", () => {
    const press = (code: string, extra: Partial<KeyboardEvent> = {}) => {
        return { altKey: false, code, ctrlKey: true, metaKey: false, shiftKey: false, ...extra };
    };
    const browser = { inDesktopShell: false, isMac: false };

    it("steps on with Ctrl and the key left of 1, and back with Shift", () => {
        expect(switchStepOf(press("Backquote"), browser)).toBe(1);
        expect(switchStepOf(press("Backquote", { shiftKey: true }), browser)).toBe(-1);
        expect(switchStepOf(press("Backquote", { ctrlKey: false }), browser)).toBeUndefined();
        expect(switchStepOf(press("Backquote", { altKey: true }), browser)).toBeUndefined();
    });

    it("takes Ctrl+Tab only in the desktop app, and the ISO key only on a Mac", () => {
        expect(switchStepOf(press("Tab"), browser)).toBeUndefined();
        expect(switchStepOf(press("Tab"), { inDesktopShell: true, isMac: false })).toBe(1);
        expect(switchStepOf(press("IntlBackslash"), browser)).toBeUndefined();
        expect(switchStepOf(press("IntlBackslash"), { inDesktopShell: false, isMac: true })).toBe(1);
    });
});
