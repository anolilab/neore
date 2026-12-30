import { describe, expect, it } from "vitest";

import type { ShownRow } from "../chunk-batcher";
import type { ChatFile } from "../files/chat-files";
import { ownIdsOf, ownMessagesOf, previewOf } from "./own-messages";
import { counterText, jumpEventText, ownMessagesText, placeText } from "./text";

const row = (over: Partial<ShownRow> = {}): ShownRow => {
    const text = over.text ?? "Why?";

    return { createdAt: 1, id: "q1", isOwn: true, role: "user", shareText: text, status: "success", syncedAt: 1, text, threadId: "t1", updatedAt: 1, ...over };
};
const file = (over: Partial<ChatFile> = {}): ChatFile => {
    return { isImage: false, mediaType: "application/pdf", name: "report.pdf", url: "https://a.test/1", ...over };
};
const image = file({ isImage: true, mediaType: "image/png", name: "a.png" });

describe("the person's own messages", () => {
    it("leaves out everybody else's", () => {
        const rows = [row(), row({ id: "a1", isOwn: undefined, role: "assistant" }), row({ id: "q2", isOwn: undefined }), row({ id: "q3" })];

        expect(ownIdsOf(rows)).toStrictEqual(["q1", "q3"]);
        expect(ownMessagesOf(rows).map(({ id }) => id)).toStrictEqual(["q1", "q3"]);
    });

    it.each<[string, Partial<ShownRow>, string]>([
        ["its words on one line", { text: "Why is\n\nit   blue?" }, "Why is it blue?"],
        ["its words, not its file", { files: [image], text: "Look" }, "Look"],
        ["a picture", { files: [image, image], text: "" }, "Image"],
        ["a file by its name", { files: [file(), image], text: "" }, "File: report.pdf, Image"],
        ["a voice note by what it says", { files: [file({ isVoiceNote: true })], shareText: "call Ana", text: "", voiceTranscript: "call Ana" }, "Voice note: call Ana"],
        ["a voice note nobody could write down", { files: [file({ isVoiceNote: true })], text: "" }, "Voice note"],
        ["a saved copy's file", { shareText: "", text: "[Attachment]\n[Attachment]" }, "Attachment"],
    ])("shows %s", (_name, over, preview) => {
        expect(previewOf(row(over))).toBe(preview);
    });

    it("cuts a long message", () => {
        const preview = previewOf(row({ text: "word ".repeat(200) }));

        expect(preview).toHaveLength(120);
    });
});

const SLOT = /[{}]/u;

describe("what is said of the place", () => {
    const en = ownMessagesText("en");

    it("claims no total while older messages are not loaded", () => {
        expect(counterText({ isWhole: true, position: 3, total: 12 }, en)).toBe("3 of 12");
        expect(counterText({ isWhole: false, position: 3, total: 12 }, en)).toBe("3 of 12+");
        expect(placeText({ isWhole: false, position: 3, total: 12 }, en)).toBe("Your message 3 of 12 loaded");
        expect(counterText({ isWhole: false, position: undefined, total: 12 }, en)).toBe("Yours: 12+");
    });

    it("says the message it went to, whatever that holds", () => {
        expect(jumpEventText({ id: "q1", isWhole: true, kind: "went", position: 1, total: 2 }, () => "use {place}", en)).toBe("Your message 1 of 2: use {place}");
    });

    it.each(["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"])("fills every slot in %s", (locale) => {
        const text = ownMessagesText(locale);
        const place = { isWhole: false, position: 3, total: 12 };
        const said = [counterText(place, text), counterText({ ...place, position: undefined }, text), placeText(place, text), placeText({ ...place, isWhole: true }, text), placeText({ ...place, position: undefined }, text)];

        for (const words of said) {
            expect(words).toContain("12");
            expect(words).not.toMatch(SLOT);
        }
    });
});
