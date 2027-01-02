import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isExtractable } from "../agent/extraction";
import { CHAT_UPLOAD_ALLOWED_MIME } from "./chat-upload";
import {
    chatAttachmentLimit,
    chatUploadLimit,
    exceedsDocumentLimit,
    isDocumentMimeType,
    MARKDOWN_EXTRACTION_MAX_BYTES,
    MAX_EXTRACTION_DOCUMENT_BYTES,
    MAX_EXTRACTION_DOCUMENT_MEGABYTES,
    MAX_JOB_DOCUMENT_BYTES,
} from "./document-limits";

describe("document limits", () => {
    it("caps documents at 25 MiB", () => {
        expect(MAX_EXTRACTION_DOCUMENT_BYTES).toBe(25 * 1024 * 1024);
        expect(MAX_EXTRACTION_DOCUMENT_MEGABYTES).toBe(25);
        expect(exceedsDocumentLimit(MAX_EXTRACTION_DOCUMENT_BYTES)).toBe(false);
        expect(exceedsDocumentLimit(MAX_EXTRACTION_DOCUMENT_BYTES + 1)).toBe(true);
    });

    it("extracts a document as Markdown only up to 5 MiB", () => {
        expect(MARKDOWN_EXTRACTION_MAX_BYTES).toBe(5 * 1024 * 1024);
        expect(MARKDOWN_EXTRACTION_MAX_BYTES).toBeLessThan(MAX_EXTRACTION_DOCUMENT_BYTES);
    });

    it("matches the parser's own cap", () => {
        // The Worker's 413 must agree with what the backend and the UI let through.
        const shape = readFileSync(join(import.meta.dirname, "../../../services/document-parser/src/shape.rs"), "utf8");

        expect(shape).toContain("pub const MAX_DOCUMENT_BYTES: usize = 25 * 1024 * 1024;");
    });

    it.each([
        ["application/pdf", true],
        ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", true],
        ["text/plain", true],
        ["application/octet-stream", true],
        ["image/png", false],
        ["audio/mpeg", false],
        ["Video/MP4", false],
    ])("%s is a document: %s", (mimeType, expected) => {
        expect(isDocumentMimeType(mimeType)).toBe(expected);
    });
});

describe("chat attachment limits", () => {
    it.each([
        ["application/pdf", true, 25 * 1024 * 1024],
        ["text/markdown", true, 25 * 1024 * 1024],
        ["image/png", false, 20 * 1024 * 1024],
        ["audio/mpeg", false, 20 * 1024 * 1024],
        ["video/mp4", false, 100 * 1024 * 1024],
        [" Video/MP4 ", false, 100 * 1024 * 1024],
    ])("%s: document %s, at most %d bytes", (mimeType, isDocument, maxBytes) => {
        expect(chatAttachmentLimit(mimeType)).toStrictEqual({ isDocument, maxBytes });
    });

    it("gives documents exactly the extraction cap", () => {
        expect(chatAttachmentLimit("application/pdf").maxBytes).toBe(MAX_EXTRACTION_DOCUMENT_BYTES);
    });
});

describe("chatUploadLimit", () => {
    it("is the chat's ordinary limit where large documents are not read", () => {
        for (const type of CHAT_UPLOAD_ALLOWED_MIME) {
            expect(chatUploadLimit(type, false)).toStrictEqual(chatAttachmentLimit(type));
        }
    });

    it("widens exactly the chat's document types that the reader reads", () => {
        for (const type of CHAT_UPLOAD_ALLOWED_MIME) {
            const widened = chatUploadLimit(type, true).maxBytes === MAX_JOB_DOCUMENT_BYTES;

            expect([type, widened]).toStrictEqual([type, chatAttachmentLimit(type).isDocument && isExtractable(type)]);
        }
    });

    it("names the reader service's own cap", () => {
        const constants = readFileSync(join(import.meta.dirname, "../../../services/document-jobs/src/constants.ts"), "utf8");

        expect(constants).toContain("export const MAX_JOB_BYTES = 2 * 1024 * 1024 * 1024;");
        expect(MAX_JOB_DOCUMENT_BYTES).toBe(2 * 1024 * 1024 * 1024);
    });
});
