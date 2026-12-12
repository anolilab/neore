// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    acceptPreviewReply,
    createReplyGate,
    guardHeldEnter,
    HELD_ENTER_GUARD_MS,
    parsePreviewReply,
    PREVIEW_REPLY_MAX_LENGTH,
    PREVIEW_REPLY_MAX_PER_FRAME,
} from "./preview-reply";
import { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";

const reply = (text: unknown, overrides: Record<string, unknown> = {}) => {
    return { source: PREVIEW_MESSAGE_SOURCE, text, type: "reply", ...overrides };
};

describe(parsePreviewReply, () => {
    it("takes the text of a well-formed reply", () => {
        expect(parsePreviewReply(reply("Option B"))).toBe("Option B");
    });

    it("refuses another source, another type, or a text that is not a string", () => {
        expect(parsePreviewReply(reply("x", { source: "other" }))).toBeUndefined();
        expect(parsePreviewReply(reply("x", { type: "render" }))).toBeUndefined();
        expect(parsePreviewReply(reply(42))).toBeUndefined();
        expect(parsePreviewReply(reply({ toString: () => "x" }))).toBeUndefined();
        expect(parsePreviewReply(null)).toBeUndefined();
        expect(parsePreviewReply("reply")).toBeUndefined();
    });

    it("refuses a text over the limit whole, and takes one at the limit", () => {
        const tooLong = reply("a".repeat(PREVIEW_REPLY_MAX_LENGTH + 1));
        const longest = reply("a".repeat(PREVIEW_REPLY_MAX_LENGTH));

        expect(parsePreviewReply(tooLong)).toBeUndefined();
        expect(parsePreviewReply(longest)).toHaveLength(PREVIEW_REPLY_MAX_LENGTH);
    });

    it("removes control characters but keeps newlines and tabs", () => {
        expect(parsePreviewReply(reply("a\u{0}b\u{7}c\u{1B}d\u{7F}e\u{85}f\u{9F}g\r\nh\ti\nj"))).toBe("abcdefg\nh\ti\nj");
    });

    it("refuses a reply with nothing but blanks or control characters", () => {
        expect(parsePreviewReply(reply(""))).toBeUndefined();
        expect(parsePreviewReply(reply("  \n\t "))).toBeUndefined();
        expect(parsePreviewReply(reply("\u{0}\u{1}"))).toBeUndefined();
        expect(parsePreviewReply(reply("\u{200B}\u{200B}"))).toBeUndefined();
    });
});

describe(createReplyGate, () => {
    it("lets a frame queue its limit, then drops the rest, counting each frame apart", () => {
        const gate = createReplyGate();

        for (let sent = 0; sent < PREVIEW_REPLY_MAX_PER_FRAME; sent += 1) {
            expect(gate(1)).toBe(true);
        }

        expect(gate(1)).toBe(false);
        expect(gate(2)).toBe(true);
    });
});

describe(acceptPreviewReply, () => {
    const base = { data: reply("Yes"), frameKey: 3, hasRecentUserAction: true, visibleKey: 3 };

    it("gives the text of a reply from the frame on screen", () => {
        expect(acceptPreviewReply({ ...base, gate: createReplyGate() })).toBe("Yes");
    });

    it("refuses a reply from a frame that is not on screen", () => {
        expect(acceptPreviewReply({ ...base, gate: createReplyGate(), visibleKey: 4 })).toBeUndefined();
    });

    it("refuses a reply sent with no recent action by the person", () => {
        expect(acceptPreviewReply({ ...base, gate: createReplyGate(), hasRecentUserAction: false })).toBeUndefined();
    });

    it("refuses a malformed reply, and does not count it against the frame", () => {
        const gate = createReplyGate(1);

        expect(acceptPreviewReply({ ...base, data: reply(7), gate })).toBeUndefined();
        expect(acceptPreviewReply({ ...base, gate })).toBe("Yes");
    });

    it("refuses the replies over the frame's limit", () => {
        const gate = createReplyGate(2);

        expect(acceptPreviewReply({ ...base, gate })).toBe("Yes");
        expect(acceptPreviewReply({ ...base, gate })).toBe("Yes");
        expect(acceptPreviewReply({ ...base, gate })).toBeUndefined();
    });
});

describe(guardHeldEnter, () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    /** A key event on the document, as a composer in focus would get it; true if it got through the window's capture. */
    const reaches = (init: KeyboardEventInit): boolean => {
        let reached = false;
        const listener = () => {
            reached = true;
        };

        document.addEventListener("keydown", listener);
        document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
        document.removeEventListener("keydown", listener);

        return reached;
    };

    it("stops only the repeats of a held Enter, then lets a new press of Enter and its repeats through, as a held Shift+Enter makes line breaks", () => {
        vi.useFakeTimers();
        guardHeldEnter();

        expect(reaches({ key: "Enter", repeat: true })).toBe(false);
        expect(reaches({ key: "a", repeat: true })).toBe(true);
        expect(reaches({ key: "Enter" })).toBe(true);
        expect(reaches({ key: "Enter", repeat: true })).toBe(true);
    });

    it("also cancels the repeat's own action, as a new paragraph in the editor", () => {
        vi.useFakeTimers();
        guardHeldEnter();

        const held = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", repeat: true });
        const fresh = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" });

        document.dispatchEvent(held);
        document.dispatchEvent(fresh);

        expect(held.defaultPrevented).toBe(true);
        expect(fresh.defaultPrevented).toBe(false);
    });

    it("keeps stopping Enter's repeats when another key is let go, and lets everything through once Enter is", () => {
        vi.useFakeTimers();
        guardHeldEnter();
        document.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }));

        expect(reaches({ key: "Enter", repeat: true })).toBe(false);

        document.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter" }));

        expect(reaches({ key: "Enter", repeat: true })).toBe(true);
    });

    it("holds until its time is up, then lets everything through", () => {
        vi.useFakeTimers();
        guardHeldEnter();
        vi.advanceTimersByTime(HELD_ENTER_GUARD_MS - 1);

        expect(reaches({ key: "Enter", repeat: true })).toBe(false);

        vi.advanceTimersByTime(1);

        expect(reaches({ key: "Enter", repeat: true })).toBe(true);
    });
});
