import { describe, expect, it } from "vitest";

import { classifyParserAnswer, EXTRACTION_MESSAGES, extractionFailureNote, RETRYABLE_EXTRACTION_REASONS } from "./extraction-reason";

describe("classifyParserAnswer", () => {
    it("reads a 422 with reason too_many_pages as too_many_pages, not unreadable", () => {
        expect(classifyParserAnswer(422, { error: "Too many pages", maxPages: 600, reason: "too_many_pages" })).toBe("too_many_pages");
    });

    it("keeps a 422 without a reason unreadable, and no_text and scanned as they were", () => {
        expect(classifyParserAnswer(422, { error: "Could not parse this document" })).toBe("unreadable");
        expect(classifyParserAnswer(422, { reason: "no_text" })).toBe("no_text");
        expect(classifyParserAnswer(422, { reason: "no_text", scanned: true })).toBe("scanned");
    });

    it("words too_many_pages for the chip and for the model, and never offers a retry", () => {
        expect(EXTRACTION_MESSAGES.too_many_pages).toBe("This document has more than 600 pages, so its text could not be read. Split it into smaller files.");
        expect(extractionFailureNote("report.pdf", "too_many_pages")).toBe("report.pdf could not be read: it has more than 600 pages");
        expect(RETRYABLE_EXTRACTION_REASONS.has("too_many_pages")).toBe(false);
    });
});
