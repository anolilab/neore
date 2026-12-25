import { describe, expect, it } from "vitest";

import { hasUnreadReply, hasUnseenReply, waitOf } from "./thread-state-rules";

const idle = { isOpen: false, isStreaming: false };

describe("hasUnreadReply", () => {
    it("is unread when a reply is newer than the last view, or nothing was ever viewed", () => {
        expect(hasUnreadReply({ lastReplyAt: 10, lastViewedAt: 5 }, idle)).toBe(true);
        expect(hasUnreadReply({ lastReplyAt: 10 }, idle)).toBe(true);
    });

    it("is read when the view is as new as the reply, or there is no reply", () => {
        expect(hasUnreadReply({ lastReplyAt: 10, lastViewedAt: 10 }, idle)).toBe(false);
        expect(hasUnreadReply({ lastViewedAt: 10 }, idle)).toBe(false);
        expect(hasUnreadReply({}, idle)).toBe(false);
    });

    it("is never unread while the thread is open or streaming", () => {
        expect(hasUnreadReply({ lastReplyAt: 10 }, { isOpen: true, isStreaming: false })).toBe(false);
        expect(hasUnreadReply({ lastReplyAt: 10 }, { isOpen: false, isStreaming: true })).toBe(false);
    });
});

describe("hasUnseenReply", () => {
    it("ignores the row context", () => {
        expect(hasUnseenReply({ lastReplyAt: 10, lastViewedAt: 5 })).toBe(true);
        expect(hasUnseenReply({ lastReplyAt: 10, lastViewedAt: 10 })).toBe(false);
        expect(hasUnseenReply({})).toBe(false);
    });
});

describe("waitOf", () => {
    it("says a command waits for the owner even while the reply runs, until the command must have ended", () => {
        expect(waitOf({ inputNeededUntil: 101, status: "running" }, 100)).toBe("action");
        expect(waitOf({ inputNeededUntil: 101, status: "active" }, 100)).toBe("action");
        expect(waitOf({ inputNeededUntil: 100, status: "running" }, 100)).toBeUndefined();
    });

    it("lets a pause go first, and shows none while a reply runs", () => {
        expect(waitOf({ awaitingInput: "approval", inputNeededUntil: 101, status: "active" }, 100)).toBe("approval");
        expect(waitOf({ awaitingInput: "question", status: "running" }, 100)).toBeUndefined();
    });
});
