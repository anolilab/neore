import { describe, expect, it } from "vitest";

import { recentChats, settled, switchStepOf, withVisit } from "./recent-chats";

const ids = (chats: { threadId: string }[]): string[] => chats.map((chat) => chat.threadId);

describe("recentChats", () => {
    const listed = [
        { _id: "old", lastReplyAt: 1, title: "Old" },
        { _id: "new", lastReplyAt: 9, title: "New" },
        { _id: "mid", lastReplyAt: 5, title: "Mid" },
    ];

    it("puts the open chat first, then the visits, then the rest by activity", () => {
        expect(ids(recentChats(["old", "mid"], listed, "mid"))).toEqual(["mid", "old", "new"]);
    });

    it("lists the sidebar's chats by activity before anything was visited, as after a reload", () => {
        expect(ids(recentChats([], listed, undefined))).toEqual(["new", "mid", "old"]);
    });

    it("lists a visited chat the list does not hold as unread, and drops an archived one", () => {
        const withArchived = [...listed, { _id: "done", status: "archived", title: "Done" }];
        const chats = recentChats(["shared", "done"], withArchived, undefined);

        expect(ids(chats)).toEqual(["shared", "new", "mid", "old"]);
        expect(chats[0]).toEqual({ isLocked: false, isUnread: true, threadId: "shared" });
    });

    it("fills an unread chat in, and passes the choice on when the chosen one is gone", () => {
        const open = { chats: recentChats(["shared"], listed, "mid", { _id: "mid", title: "Mid" }), index: 1 };

        expect(ids(open.chats)).toEqual(["mid", "shared", "new", "old"]);
        expect(settled(open, "shared", { _id: "shared", title: "From Ada" })).toMatchObject({ chats: { 1: { isUnread: false, title: "From Ada" } }, index: 1 });

        const without = settled(open, "shared", null);

        expect(without.chats[without.index]?.threadId).toBe("new");
        expect(ids(settled(open, "shared", { _id: "shared", status: "archived" }).chats)).toEqual(["mid", "new", "old"]);
        // One before the chosen chat goes: the choice stays.
        expect(settled({ ...open, index: 2 }, "shared", null)).toMatchObject({ index: 1 });
    });

    it("never carries a locked chat's title", () => {
        expect(recentChats([], [{ _id: "a", lockedAt: 4, title: "Salary review" }], undefined)).toEqual([
            { isLocked: true, isUnread: false, threadId: "a", title: undefined },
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
