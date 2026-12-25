import { describe, expect, it, vi } from "vitest";

import type { ViewContext } from "./mark-viewed";
import { createViewMarker } from "./mark-viewed";

const unread: ViewContext = { chat: { lastReplyAt: 20, lastViewedAt: 10 }, isAppActive: true, isFocused: true, isRunning: false };

describe(createViewMarker, () => {
    it("marks an unread reply once, and again for a newer one", () => {
        const mark = vi.fn(async () => {});
        const markViewed = createViewMarker(mark);

        markViewed("a", unread);
        markViewed("a", unread);

        expect(mark).toHaveBeenCalledOnce();

        markViewed("a", { ...unread, chat: { lastReplyAt: 30, lastViewedAt: 10 } });

        expect(mark).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["a reply already read", { chat: { lastReplyAt: 20, lastViewedAt: 20 } }],
        // A chat shared with the person carries none of the owner-only fields.
        ["a chat shared with the person", { chat: { status: "finish" } }],
        ["the app in the background", { isAppActive: false }],
        ["a chat behind another screen", { isFocused: false }],
        ["a reply still running here", { isRunning: true }],
        ["a reply the server says is running", { chat: { lastReplyAt: 20, lastViewedAt: 10, status: "running" } }],
        ["a locked chat", { chat: { lastReplyAt: 20, lastViewedAt: 10, lockedAt: 5 } }],
    ] as [string, Partial<ViewContext>][])("does not mark %s", (_name, change) => {
        const mark = vi.fn(async () => {});

        createViewMarker(mark)("a", { ...unread, ...change });

        expect(mark).not.toHaveBeenCalled();
    });

    it("marks a chat its pull request brought back, though its last reply was read", () => {
        const mark = vi.fn(async () => {});

        createViewMarker(mark)("a", { ...unread, chat: { lastReplyAt: 20, lastViewedAt: 20, snoozeWake: { at: 30 } } });

        expect(mark).toHaveBeenCalledOnce();
    });

    it("marks when the person returns to a reply that finished in the background", () => {
        const mark = vi.fn(async () => {});
        const markViewed = createViewMarker(mark);

        markViewed("a", { ...unread, isAppActive: false });

        expect(mark).not.toHaveBeenCalled();

        markViewed("a", unread);

        expect(mark).toHaveBeenCalledOnce();
    });

    it("says nothing of a failed call and asks again the next time the chat is seen", async () => {
        const mark = vi.fn(async () => {
            throw new Error("offline");
        });
        const markViewed = createViewMarker(mark);

        markViewed("a", unread);
        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        markViewed("a", unread);

        expect(mark).toHaveBeenCalledTimes(2);
    });
});
