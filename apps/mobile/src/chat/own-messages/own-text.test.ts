import { describe, expect, it } from "vitest";

import type { ChatFile } from "../files/chat-files";
import type { PromptMessage } from "./own-text";
import { isOwnPrompt, ownTextOf } from "./own-text";

const text = (neore?: { [mark: string]: unknown }, words = "hello") => {
    return { text: words, type: "text", ...neore && { providerMetadata: { neore } } };
};

describe(isOwnPrompt, () => {
    const prompt = (message: Partial<PromptMessage> = {}): PromptMessage => {
        return { parts: [text()], role: "user", status: "success", userId: "ana", ...message };
    };

    it.each<[string, Partial<PromptMessage>]>([
        ["typed", {}],
        ["a file with no words", { parts: [{ type: "file", url: "https://a.test/b.png" }] }],
        ["a suggestion they sent", { parts: [text({ notTyped: { draft: "suggestion" } })] }],
        ["a computer's that names nobody as its typist", { parts: [text({ notTyped: { draft: "computer" } })] }],
        ["their own words beside a guest's note", { parts: [text(), text({ guestText: "note-1" })] }],
    ])("is the reader's: %s", (_name, message) => {
        expect(isOwnPrompt(prompt(message), "ana")).toBe(true);
    });

    it.each<[string, Partial<PromptMessage>]>([
        ["a reply", { role: "assistant" }],
        ["a collaborator's", { userId: "bo" }],
        ["one whose author deleted their account", { userId: "deleted-user" }],
        ["one that names nobody", { userId: undefined }],
        ["a goal's instruction", { agentName: "neore:goal" }],
        ["a schedule's or a trigger's", { parts: [text({ appWritten: true })] }],
        ["an API key's in the cloud", { parts: [text({ outsideAgent: true })] }],
        ["an API key's on a computer", { parts: [text({ origin: { id: "k1", kind: "api_key", name: "CI" } })] }],
        ["an unattended run's", { parts: [text({ origin: { id: "r1", kind: "unattended", name: "Nightly" } })] }],
        ["a guest's note", { parts: [text({ guestText: "note-1" })] }],
        ["an admin's, written as the person", { parts: [text({ notTyped: { impersonated: true } })] }],
        ["one with a mark this app does not know", { parts: [text({ notTyped: { draft: "somewhere new" } })] }],
    ])("is not the reader's: %s", (_name, message) => {
        expect(isOwnPrompt(prompt(message), "ana")).toBe(false);
    });

    it("is nobody's while the reader is not known", () => {
        expect(isOwnPrompt(prompt(), undefined)).toBe(false);
    });
});

describe(ownTextOf, () => {
    const file = (over: Partial<ChatFile> = {}): ChatFile => {
        return { isImage: false, mediaType: "application/pdf", name: "scan.pdf", url: "https://a.test/1", ...over };
    };
    const image = file({ isImage: true, mediaType: "image/png", name: "a.png" });
    const document = text(undefined, "[Document: report.pdf]\n\nQuarterly figures");
    const noQuestion = text({ fileOnlyPrompt: true }, "Please analyze the uploaded file.");
    const said = text({ voiceTranscript: true }, "call Ana");

    it.each<[string, { files?: ChatFile[]; parts: unknown[]; voiceTranscript?: string }, string]>([
        ["what was typed", { parts: [text(undefined, "Why?")] }, "Why?"],
        ["the question about a document", { parts: [document, text(undefined, "What changed?")] }, "What changed?"],
        ["the question about a page", { parts: [text({ pageContext: { title: "News", url: "https://a.test" } }, "{}"), text(undefined, "Sum it up")] }, "Sum it up"],
        ["words that open like a label", { parts: [text(undefined, "[Document: report.pdf]\nis what I typed")] }, "[Document: report.pdf]\nis what I typed"],
        ["a picture alone", { files: [image], parts: [noQuestion, { type: "file" }] }, "Image"],
        ["two pictures once, and a file by its name", { files: [image, image, file()], parts: [noQuestion] }, "Image, File: scan.pdf"],
        ["a document alone by its name", { parts: [document, noQuestion] }, "File: report.pdf"],
        ["a document that has no name", { parts: [text(undefined, "[Attached Document]\n\nFigures"), noQuestion] }, "File"],
        ["a voice note by what it says", { files: [file({ isVoiceNote: true })], parts: [said, { type: "file" }], voiceTranscript: "call Ana" }, "Voice note: call Ana"],
        ["a voice note nobody could write down", { files: [file({ isVoiceNote: true })], parts: [noQuestion, { type: "file" }] }, "Voice note"],
        ["a file with no address", { parts: [noQuestion, { type: "file" }] }, "Attachment"],
        ["an image asked for with no words", { parts: [text({ placeholder: true }, "Generate an image")] }, "Generate an image"],
    ])("shows %s", (_name, { files = [], parts, voiceTranscript }, expected) => {
        expect(ownTextOf({ files, parts, voiceTranscript })).toBe(expected);
    });
});
