import { describe, expect, it, vi } from "vitest";

import { MAX_COMPOSE_CHARS } from "../site.js";
import { insertDictation } from "./insert.js";

/** Text that comes right after the person ended the recording, and text that does not. */
const OWN = { mayFocus: true, typingSince: 1000 };
const LATE = { mayFocus: false, typingSince: 1000 };

const dependencies = ({ canTakeDraft = true, isSameAccount = true, typedAt = 0 } = {}) => {
    return {
        canTakeDraft: () => canTakeDraft,
        handOffDraft: vi.fn(),
        isSameAccount: async () => isSameAccount,
        isTypingInNeore: (since: number) => typedAt >= since,
        notify: vi.fn(),
        writeClipboard: vi.fn(async (_text: string) => {}),
    };
};

describe("insertDictation", () => {
    it("puts the text in the composer as a draft", async () => {
        const d = dependencies();

        await insertDictation(d, "  hello world \n", OWN);
        expect(d.handOffDraft).toHaveBeenCalledWith("hello world", true);
        expect(d.writeClipboard).not.toHaveBeenCalled();
        expect(d.notify).not.toHaveBeenCalled();
    });

    it("stays behind and says where the text is when it may not take the focus", async () => {
        const d = dependencies();

        await insertDictation(d, "hello world", LATE);
        expect(d.handOffDraft).toHaveBeenCalledWith("hello world", false);
        expect(d.notify).toHaveBeenCalledWith("Dictation", expect.stringContaining("of the chat that was open or of a new one"));
    });

    it.each([
        ["the main window cannot take it", { canTakeDraft: false }, "no chat open"],
        ["another account is signed in by now", { isSameAccount: false }, "another account"],
    ])("copies the text and says so when %s", async (_name, state, reason) => {
        const d = dependencies(state);

        await insertDictation(d, "hello world", OWN);
        expect(d.notify).toHaveBeenCalledExactlyOnceWith("Dictation", expect.stringContaining(reason));
        expect(d.notify).toHaveBeenCalledWith("Dictation", expect.stringContaining("is on your clipboard"));
        expect(d.writeClipboard).toHaveBeenCalledWith("hello world");
        expect(d.handOffDraft).not.toHaveBeenCalled();
    });

    it.each([
        ["however late the text comes", LATE],
        ["also right after their own press", OWN],
    ])("copies the text instead of changing the chat under the hands of a person who types in it, %s", async (_name, how) => {
        const d = dependencies({ typedAt: how.typingSince });

        await insertDictation(d, "hello world", how);
        expect(d.handOffDraft).not.toHaveBeenCalled();
        expect(d.writeClipboard).toHaveBeenCalledWith("hello world");
        expect(d.notify).toHaveBeenCalledExactlyOnceWith("Dictation", expect.stringContaining("you were typing in Neore"));
    });

    it("puts late text in the composer for a person who only waits, though they typed before", async () => {
        const d = dependencies({ typedAt: LATE.typingSince - 1 });

        await insertDictation(d, "hello world", LATE);
        expect(d.handOffDraft).toHaveBeenCalledWith("hello world", false);
        expect(d.writeClipboard).not.toHaveBeenCalled();
    });

    it("does not say the text is on the clipboard when the clipboard refused it", async () => {
        const d = dependencies({ canTakeDraft: false });

        d.writeClipboard.mockRejectedValue(new Error("clipboard busy"));
        await insertDictation(d, "hello world", OWN);
        expect(d.notify).toHaveBeenCalledExactlyOnceWith("Dictation", expect.stringContaining("could not copy"));
    });

    it("clamps what it hands over", async () => {
        const d = dependencies();

        await insertDictation(d, "x".repeat(MAX_COMPOSE_CHARS + 500), OWN);

        expect(d.handOffDraft.mock.calls[0]?.[0]).toHaveLength(MAX_COMPOSE_CHARS);
    });
});
