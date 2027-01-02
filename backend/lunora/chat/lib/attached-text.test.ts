import { describe, expect, it } from "vitest";

import {
    documentTextPart,
    isAttachedContentText,
    isStoredAttachmentText,
    attachmentContentPart,
    messagesCarryAttachedText,
    unreadDocumentPart,
} from "./attached-text";
import { formatPageContextPart } from "./page-context";

describe("documentTextPart", () => {
    it("opens with a label naming the file, then the extracted text", () => {
        expect(documentTextPart("report.pdf", "body")).toMatchObject({ text: "[Document: report.pdf]\n\nbody", type: "text" });
        expect(documentTextPart(undefined, "body")).toMatchObject({ text: "[Attached Document]\n\nbody", type: "text" });
    });

    it("keeps the label on one line, whatever the file is called", () => {
        expect(documentTextPart("a\nb  c.pdf", "body").text).toBe("[Document: a b c.pdf]\n\nbody");
    });
});

describe("unreadDocumentPart", () => {
    const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

    it("stands in for a DOCX whose text could not be read, with the reason and the document label", () => {
        const part = unreadDocumentPart("plan.docx", { extractionReason: "no_text", extractionStatus: "failed", mediaType: DOCX });

        expect(part).toEqual({ text: "[Document: plan.docx]\n\nplan.docx could not be read: it contains no text", type: "text" });
        expect(isAttachedContentText(part!.text)).toBe(true);
    });

    it("names the parser's limits for a row no job read (as before document jobs), and none for a row a job read", () => {
        const note = (extractionJobId?: string) =>
            unreadDocumentPart("big.docx", { extractionJobId, extractionReason: "too_many_pages", extractionStatus: "failed", mediaType: DOCX })?.text;

        expect(note()).toContain("could not be read: it has more than 600 pages");
        expect(note("abandoned:job1")).toContain("could not be read: it has more than 600 pages");
        expect(note("job1")).toContain("could not be read: it has too many pages");
        expect(
            unreadDocumentPart("big.docx", { extractionJobId: "job1", extractionReason: "too_large", extractionStatus: "failed", mediaType: DOCX })?.text,
        ).toContain("could not be read: it is too large");
    });

    it("words a failure with no stored reason as a plain failure, never from the stored error", () => {
        expect(unreadDocumentPart("a.pptx", { extractionStatus: "failed", mediaType: "application/vnd.ms-powerpoint" })?.text).toContain(
            "could not be read: reading it failed",
        );
    });

    it("leaves readable text files, which a model opens as the file, alone", () => {
        expect(unreadDocumentPart("a.txt", { extractionStatus: "failed", mediaType: "text/plain" })).toBeUndefined();
        expect(unreadDocumentPart("a.csv", { extractionStatus: "failed", mediaType: "text/csv" })).toBeUndefined();
    });

    it("leaves images, PDFs, and documents that were read or are still being read alone", () => {
        expect(unreadDocumentPart("a.pdf", { extractionStatus: "failed", mediaType: "application/pdf" })).toBeUndefined();
        expect(unreadDocumentPart("a.png", { extractionStatus: "failed", mediaType: "image/png" })).toBeUndefined();
        expect(unreadDocumentPart("a.docx", { extractionStatus: "completed", mediaType: DOCX })).toBeUndefined();
        expect(unreadDocumentPart("a.docx", { extractionStatus: "pending", mediaType: DOCX })).toBeUndefined();
    });

    it.each(["processing", "pending", "failed"])("never lets a document too large to send go as the raw file (%s, a PDF included)", (extractionStatus) => {
        const unread = unreadDocumentPart("big.pdf", { extractionReason: "too_large", extractionStatus, isTooLargeToSend: true, mediaType: "application/pdf" });

        expect(unread?.text).toContain("big.pdf");
        expect(attachmentContentPart({ filename: "big.pdf", filePart: { type: "file" }, unread })?.kind).toBe("unread");
    });
});

describe("attachmentContentPart", () => {
    const filePart = { data: "u", mediaType: "application/octet-stream", type: "file" };

    it("puts a failed DOCX's note where its text would go, never the raw file", () => {
        const unread = unreadDocumentPart("a.docx", { extractionStatus: "failed", mediaType: "application/msword" });

        expect(attachmentContentPart({ filename: "a.docx", filePart, unread })).toEqual({ kind: "unread", part: unread });
    });

    it("prefers an image, then the text, then the note, then the raw file", () => {
        const imagePart = { image: "u", type: "image" };

        expect(attachmentContentPart({ filename: "a", filePart, imagePart, text: "t" })?.kind).toBe("image");
        expect(attachmentContentPart({ filename: "a", filePart, text: "t", unread: { text: "n", type: "text" } })).toMatchObject({ kind: "text" });
        expect(attachmentContentPart({ filename: "a", filePart })).toEqual({ kind: "file", part: filePart });
        expect(attachmentContentPart({ filename: "a" })).toBeUndefined();
    });
});

describe("isStoredAttachmentText", () => {
    it("recognises the labels the chat start and messenger store, alone on their line", () => {
        expect(isStoredAttachmentText(documentTextPart("a.pdf", "x").text)).toBe(true);
        expect(isStoredAttachmentText(documentTextPart(undefined, "x").text)).toBe(true);
        expect(isStoredAttachmentText("typed\n[Document: a.txt]\nbody")).toBe(true);
        expect(isStoredAttachmentText(formatPageContextPart({ text: "x", title: "t", url: "https://example.com" }).text)).toBe(true);
    });

    it("leaves a line that only opens like a label", () => {
        expect(isStoredAttachmentText("Explain this marker:\n[Document: oops")).toBe(false);
        expect(isStoredAttachmentText("[Document: a] is how it opens")).toBe(false);
        expect(isStoredAttachmentText("[Document:]")).toBe(false);
        expect(isStoredAttachmentText("[Attached Document] with more")).toBe(false);
    });
});

describe("isAttachedContentText", () => {
    it("recognises every shape the chat start puts attached content in", () => {
        expect(isAttachedContentText(documentTextPart("a.pdf", "x").text)).toBe(true);
        expect(isAttachedContentText(documentTextPart(undefined, "x").text)).toBe(true);
        expect(isAttachedContentText(formatPageContextPart({ text: "x", title: "t", url: "https://example.com" }).text)).toBe(true);
        expect(isAttachedContentText("typed\n\n[Document: a.txt]\nbody")).toBe(true);
    });

    it("does not flag ordinary typed text", () => {
        expect(isAttachedContentText("summarise the Document class")).toBe(false);
        expect(isAttachedContentText("")).toBe(false);
    });
});

describe("messagesCarryAttachedText", () => {
    it("reads user text parts and strings, and ignores other roles", () => {
        expect(messagesCarryAttachedText([{ content: [documentTextPart("a.pdf", "x")], role: "user" }])).toBe(true);
        expect(messagesCarryAttachedText([{ content: "[Document: a.txt]\nx", role: "user" }])).toBe(true);
        expect(messagesCarryAttachedText([{ content: [{ text: "hi", type: "text" }], role: "user" }])).toBe(false);
        expect(messagesCarryAttachedText([{ content: [{ text: "hello", type: "text" }], role: "assistant" }])).toBe(false);
    });

    it("trusts the structural page marker even when the label text was changed", () => {
        const part = { providerOptions: { neore: { pageContext: { kind: "page" } } }, text: "renamed", type: "text" };

        expect(messagesCarryAttachedText([{ content: [part], role: "user" }])).toBe(true);
    });
});
