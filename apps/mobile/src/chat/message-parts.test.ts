import { describe, expect, it } from "vitest";

import { displayTextOf, shareTextOf, shownRoleOf, voiceTranscriptOf } from "./message-parts";
import { shareableMessageText, shareLabel } from "./share-message";

describe("message parts", () => {
    it("shows a label for an attachment, and shares nothing for it", () => {
        const parts = [{ type: "image" }];

        expect(displayTextOf(parts)).toBe("[Attachment]");
        expect(shareTextOf(parts)).toBe("");
        expect(shareableMessageText({ text: shareTextOf(parts) })).toBeUndefined();
    });

    it("says where a coding agent went on by itself, and shares nothing for it", () => {
        const parts = [{ data: { agentLabel: "Claude Code" }, id: "s1", type: "data-ownTurn" }];

        expect(displayTextOf(parts)).toBe("Claude Code continued on its own");
        expect(displayTextOf([{ type: "data-ownTurn" }])).toBe("The agent continued on its own");
        expect(shareTextOf(parts)).toBe("");
    });

    it("draws a command's report as a line from nobody, and shows and shares none of its output", () => {
        const parts = [{ providerMetadata: { neore: { commandOutput: true } }, text: 'Output: "secret"', type: "text" }];

        expect(shownRoleOf({ parts, role: "user" })).toBe("system");
        expect(shownRoleOf({ parts: [{ text: "hi", type: "text" }], role: "user" })).toBe("user");
        expect(displayTextOf(parts)).toBe("A command on your computer ended");
        expect(shareTextOf(parts)).toBe("");
    });

    it("shares the text of a mixed message without the attachment label", () => {
        const parts = [{ text: "Look at this", type: "text" }, { type: "file" }];

        expect(displayTextOf(parts)).toBe("Look at this[Attachment]");
        expect(shareTextOf(parts)).toBe("Look at this");
    });

    it("shares the typed prompt of a message with attached page, and never the page", () => {
        const parts = [
            { providerMetadata: { neore: { pageContext: { title: "Page" } } }, text: "Page title: Page\nSelected text: secret", type: "text" },
            { text: "Summarise this", type: "text" },
        ];

        expect(shareTextOf(parts)).toBe("Summarise this");
    });

    it("keeps what a voice note says apart from what was typed, and shares both", () => {
        const spoken = { providerMetadata: { neore: { voiceTranscript: true } }, text: "Move the review", type: "text" };
        const parts = [{ text: "About the launch", type: "text" }, spoken, { type: "file" }];

        expect(displayTextOf(parts, (part) => part === parts[2])).toBe("About the launch");
        expect(voiceTranscriptOf(parts)).toBe("Move the review");
        expect(shareTextOf(parts)).toBe("About the launch Move the review");
        expect(voiceTranscriptOf([null, { text: "typed", type: "text" }])).toBeUndefined();
    });

    it("joins adjacent text parts with a space, as the server does", () => {
        expect(shareTextOf([{ text: "Hello", type: "text" }, { text: "world", type: "text" }])).toBe("Hello world");
    });

    it("skips an empty text part", () => {
        expect(shareTextOf([{ text: "first", type: "text" }, { text: "", type: "text" }, { text: "second", type: "text" }])).toBe("first second");
    });

    it("labels a mixed message by the text it shares, not by its attachment label", () => {
        const parts = [{ type: "image" }, { text: "Look at this", type: "text" }];

        expect(shareLabel({ role: "user", text: shareTextOf(parts) })).toBe("Share your message: Look at this");
    });
});
