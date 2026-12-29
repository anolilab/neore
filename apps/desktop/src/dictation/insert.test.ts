import { describe, expect, it, vi } from "vitest";

import { MAX_COMPOSE_CHARS } from "../site.js";
import { insertDictation } from "./insert.js";

const dependencies = ({ canTakeDraft = true, isSameAccount = true } = {}) => {
    return {
        canTakeDraft: () => canTakeDraft,
        handOffDraft: vi.fn(),
        isSameAccount: async () => isSameAccount,
        notify: vi.fn(),
        writeClipboard: vi.fn(async (_text: string) => {}),
    };
};

describe("insertDictation", () => {
    it("puts the text in the composer as a draft", async () => {
        const d = dependencies();

        await insertDictation(d, "  hello world \n", true);
        expect(d.handOffDraft).toHaveBeenCalledWith("hello world", true);
        expect(d.writeClipboard).not.toHaveBeenCalled();
        expect(d.notify).not.toHaveBeenCalled();
    });

    it("stays behind and says where the text is when it may not take the focus", async () => {
        const d = dependencies();

        await insertDictation(d, "hello world", false);
        expect(d.handOffDraft).toHaveBeenCalledWith("hello world", false);
        expect(d.notify).toHaveBeenCalledWith("Dictation", expect.stringContaining("new chat"));
    });

    it.each([
        ["the main window cannot take it", { canTakeDraft: false }, "no chat open"],
        ["another account is signed in by now", { isSameAccount: false }, "another account"],
    ])("copies the text and says so when %s", async (_name, state, reason) => {
        const d = dependencies(state);

        await insertDictation(d, "hello world", true);
        expect(d.notify).toHaveBeenCalledExactlyOnceWith("Dictation", expect.stringContaining(reason));
        expect(d.notify).toHaveBeenCalledWith("Dictation", expect.stringContaining("is on your clipboard"));
        expect(d.writeClipboard).toHaveBeenCalledWith("hello world");
        expect(d.handOffDraft).not.toHaveBeenCalled();
    });

    it("does not say the text is on the clipboard when the clipboard refused it", async () => {
        const d = dependencies({ canTakeDraft: false });

        d.writeClipboard.mockRejectedValue(new Error("clipboard busy"));
        await insertDictation(d, "hello world", true);
        expect(d.notify).toHaveBeenCalledExactlyOnceWith("Dictation", expect.stringContaining("could not copy"));
    });

    it("clamps what it hands over", async () => {
        const d = dependencies();

        await insertDictation(d, "x".repeat(MAX_COMPOSE_CHARS + 500), true);

        expect(d.handOffDraft.mock.calls[0]?.[0]).toHaveLength(MAX_COMPOSE_CHARS);
    });
});
