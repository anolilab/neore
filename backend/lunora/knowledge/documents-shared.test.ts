import { describe, expect, it } from "vitest";

import { KNOWLEDGE_DOCUMENT_MIME_TYPES } from "../vault/lib/file-constants";
import { isAcceptedDocumentType } from "./documents-shared";

describe(isAcceptedDocumentType, () => {
    it("takes every type the knowledge dropzone offers", () => {
        for (const type of KNOWLEDGE_DOCUMENT_MIME_TYPES) {
            expect(isAcceptedDocumentType(type)).toBe(true);
        }
    });

    it("takes the OpenDocument spreadsheet and presentation and the e-book the parser reads", () => {
        expect(isAcceptedDocumentType("application/vnd.oasis.opendocument.spreadsheet")).toBe(true);
        expect(isAcceptedDocumentType("application/vnd.oasis.opendocument.presentation")).toBe(true);
        expect(isAcceptedDocumentType("application/epub+zip")).toBe(true);
    });

    it("refuses an archive and an image", () => {
        expect(isAcceptedDocumentType("application/zip")).toBe(false);
        expect(isAcceptedDocumentType("image/png")).toBe(false);
    });
});
