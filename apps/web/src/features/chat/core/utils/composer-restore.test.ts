import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    decodeDataUrl,
    extractComposerRestorePayload,
    isFileQuoteRequest,
    onComposerRestore,
    requestComposerRestore,
    restoreFileName,
    takenByCloudComposer,
    textAfterRestore,
} from "./composer-restore";

describe(extractComposerRestorePayload, () => {
    it("brings a voice note back as its recording with its words, not as typed text", () => {
        expect(
            extractComposerRestorePayload({
                parts: [
                    { text: "about the launch", type: "text" },
                    { providerMetadata: { neore: { voiceTranscript: true } }, text: "Move the review", type: "text" },
                    { filename: "voice-note.wav", mediaType: "audio/wav", type: "file", url: "https://files.test/n" },
                    { filename: "a.png", mediaType: "image/png", type: "file", url: "https://files.test/a" },
                ],
                text: "about the launch Move the review",
            }),
        ).toStrictEqual({
            files: [
                { filename: "voice-note.wav", mediaType: "audio/wav", url: "https://files.test/n", voiceTranscript: "Move the review" },
                { filename: "a.png", mediaType: "image/png", url: "https://files.test/a" },
            ],
            text: "about the launch",
        });
    });

    it("knows a note without a transcript as one, and gives the words of two notes back once", () => {
        const note = { filename: "voice-note.wav", mediaType: "audio/wav", type: "file", url: "https://files.test/n" };
        const words = { providerMetadata: { neore: { voiceTranscript: true } }, text: "one\n\ntwo", type: "text" };

        expect(extractComposerRestorePayload({ parts: [note] }).files.map((file) => file.voiceTranscript)).toStrictEqual([""]);
        expect(extractComposerRestorePayload({ parts: [words, note, note] }).files.map((file) => file.voiceTranscript)).toStrictEqual(["one\n\ntwo", ""]);
    });

    it("collects text and file parts", () => {
        expect(
            extractComposerRestorePayload({
                parts: [
                    { text: "look at this", type: "text" },
                    { filename: "a.png", mediaType: "image/png", type: "file", url: "https://x/a.png" },
                    { type: "file" },
                ],
            }),
        ).toStrictEqual({ files: [{ filename: "a.png", mediaType: "image/png", url: "https://x/a.png" }], text: "look at this" });
    });

    it("prefers message.text when present", () => {
        expect(extractComposerRestorePayload({ parts: [{ text: "part", type: "text" }], text: "whole" }).text).toBe("whole");
    });
});

describe(restoreFileName, () => {
    it("keeps the original name or derives one from the media type", () => {
        expect(restoreFileName({ filename: "doc.pdf", mediaType: "application/pdf", url: "" }, 0)).toBe("doc.pdf");
        expect(restoreFileName({ mediaType: "image/jpeg", url: "" }, 1)).toBe("attachment-2.jpg");
        expect(restoreFileName({ mediaType: "application/x-thing", url: "" }, 0)).toBe("attachment-1.xthing");
    });
});

describe(decodeDataUrl, () => {
    it("decodes base64 and percent-encoded data URLs", async () => {
        const base64 = decodeDataUrl("data:text/plain;base64,aGVsbG8=");

        expect(base64?.type).toBe("text/plain");
        await expect(base64?.text()).resolves.toBe("hello");

        const plain = decodeDataUrl("data:text/plain;charset=utf-8,a%20b");

        await expect(plain?.text()).resolves.toBe("a b");
    });

    it("returns null for non-data URLs", () => {
        expect(decodeDataUrl("https://example.com/x.png")).toBeNull();
    });
});

describe(textAfterRestore, () => {
    it("replaces the text unless the request appends", () => {
        expect(textAfterRestore("typed", { files: [], text: "restored" })).toBe("restored");
    });

    it("keeps an unsent message and adds the new text after it", () => {
        expect(textAfterRestore("typed so far  ", { append: true, files: [], text: "dictated" })).toBe("typed so far\ndictated");
    });

    it("uses the new text alone when the composer is empty", () => {
        expect(textAfterRestore("  ", { append: true, files: [], text: "dictated" })).toBe("dictated");
    });
});

describe("restore event bridge", () => {
    it("delivers the payload to subscribers until unsubscribed", () => {
        const handler = vi.fn();
        const unsubscribe = onComposerRestore(handler);
        const payload = { files: [], text: "again" };

        requestComposerRestore(payload);
        unsubscribe();
        requestComposerRestore(payload);

        expect(handler).toHaveBeenCalledOnce();
        expect(handler).toHaveBeenCalledWith(payload);
    });
});

describe("page context", () => {
    it("restores only the typed text, not an attached web page", () => {
        const payload = extractComposerRestorePayload({
            parts: [
                {
                    providerMetadata: { neore: { pageContext: { kind: "page", title: "Docs", url: "https://example.com" } } },
                    text: "[Web page context]\n<web_page>{}</web_page>",
                    type: "text",
                },
                { text: "Summarize this", type: "text" },
            ],
            text: "[Web page context]\n<web_page>{}</web_page>\nSummarize this",
        });

        expect(payload.text).toBe("Summarize this");
    });

    it("keeps message.text for messages without the marker", () => {
        expect(extractComposerRestorePayload({ parts: [{ text: "a", type: "text" }], text: "a" }).text).toBe("a");
    });
});

describe("a request that quotes lines of a file", () => {
    const FILE = { endLine: 3, path: "src/a.ts", startLine: 2, threadId: "thread-1", viewedAt: 0 };

    // The channel holds one request for whoever takes it next: one an earlier test left must not reach these.
    beforeEach(() => {
        onComposerRestore(() => undefined)();
    });

    it("is told apart from a quote of a message", () => {
        expect(isFileQuoteRequest({ files: [], quote: { file: FILE, messageId: "", text: "x" }, text: "" })).toBe(true);
        expect(isFileQuoteRequest({ files: [], quote: { messageId: "m", text: "x" }, text: "" })).toBe(false);
        expect(isFileQuoteRequest({ files: [], text: "x" })).toBe(false);
    });

    it("is never taken by the cloud composer, and waits for the composer that takes it", () => {
        const cloud = vi.fn();
        const host = vi.fn();
        const stopCloud = onComposerRestore(cloud, takenByCloudComposer);

        requestComposerRestore({ files: [], quote: { file: FILE, messageId: "", text: "lines" }, text: "" });

        expect(cloud).not.toHaveBeenCalled();

        // The composer of the thread's folder, mounting later, takes it.
        const stopHost = onComposerRestore(host, isFileQuoteRequest);

        expect(host).toHaveBeenCalledTimes(1);
        expect(host.mock.calls[0]?.[0]?.quote?.file).toEqual(FILE);
        stopCloud();
        stopHost();
    });

    it("counts a selection from a prompt that quoted a file as lines of a file, so the cloud composer leaves it too", () => {
        const selection = { files: [], quote: { fileText: true, messageId: "m", text: "const a = 1;" }, text: "" };

        expect(isFileQuoteRequest(selection)).toBe(true);
        expect(takenByCloudComposer(selection)).toBe(false);
    });

    it("leaves the cloud composer every other request", () => {
        const cloud = vi.fn();
        const stop = onComposerRestore(cloud, takenByCloudComposer);

        requestComposerRestore({ files: [], quote: { messageId: "m", text: "a reply" }, text: "" });
        requestComposerRestore({ files: [], text: "restored" });

        expect(cloud).toHaveBeenCalledTimes(2);
        stop();
    });
});
