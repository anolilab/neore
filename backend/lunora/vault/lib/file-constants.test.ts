import { describe, expect, it } from "vitest";

import { KNOWLEDGE_DOCUMENT_MIME_TYPES, UPLOAD_ALLOWED_MIME } from "./file-constants";

const allowed: ReadonlyArray<string> = UPLOAD_ALLOWED_MIME;

describe("UPLOAD_ALLOWED_MIME", () => {
    it("names no type twice", () => {
        expect(new Set(allowed).size).toBe(allowed.length);
    });

    it("leaves archives out", () => {
        expect(allowed).not.toContain("application/zip");
    });
});

describe("KNOWLEDGE_DOCUMENT_MIME_TYPES", () => {
    it("is a subset of the upload allowlist, so no picked file is refused afterwards", () => {
        for (const type of KNOWLEDGE_DOCUMENT_MIME_TYPES) {
            expect(allowed).toContain(type);
        }
    });
});
