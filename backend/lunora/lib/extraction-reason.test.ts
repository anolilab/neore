import { describe, expect, it } from "vitest";

import {
    classifyParserAnswer,
    EXTRACTION_MESSAGES,
    extractionFailureNote,
    isStalePending,
    jobReasonOf,
    RETRYABLE_EXTRACTION_REASONS,
    STALE_JOB_MS,
    STALE_PENDING_MS,
} from "./extraction-reason";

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

describe("isStalePending", () => {
    const now = 1_800_000_000_000;

    it("keeps its rule for a pending row with no job", () => {
        expect(isStalePending({ extractionPendingAt: now - STALE_PENDING_MS - 1, extractionStatus: "pending" }, now)).toBe(true);
        expect(isStalePending({ extractionPendingAt: now - STALE_PENDING_MS, extractionStatus: "pending" }, now)).toBe(false);
        expect(isStalePending({ extractionStatus: "pending" }, now)).toBe(false);
        // A processing row with no job was never stale, and is not now.
        expect(isStalePending({ extractionPendingAt: now - 10 * STALE_JOB_MS, extractionStatus: "processing" }, now)).toBe(false);
    });

    it("judges a job by its progress, so a long job that keeps reporting is never shown as failed", () => {
        const startedThreeHoursAgo = now - 3 * 60 * 60 * 1000;

        expect(
            isStalePending(
                {
                    extractionJobId: "j",
                    extractionPendingAt: startedThreeHoursAgo,
                    extractionProgress: { updatedAt: now - 1000 },
                    extractionStatus: "processing",
                },
                now,
            ),
        ).toBe(false);
        expect(
            isStalePending(
                {
                    extractionJobId: "j",
                    extractionPendingAt: startedThreeHoursAgo,
                    extractionProgress: { updatedAt: now - STALE_JOB_MS - 1 },
                    extractionStatus: "processing",
                },
                now,
            ),
        ).toBe(true);
    });

    it("judges a job that has reported nothing by when it started, with a window longer than a slice takes", () => {
        expect(STALE_JOB_MS).toBeGreaterThan(5 * 60 * 1000);
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: now - STALE_JOB_MS, extractionStatus: "processing" }, now)).toBe(false);
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: now - STALE_JOB_MS - 1, extractionStatus: "processing" }, now)).toBe(true);
        expect(isStalePending({ extractionJobId: "j", extractionStatus: "processing" }, now)).toBe(false);
    });

    it("does not call a finished or failed job stale", () => {
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: 1, extractionStatus: "completed" }, now)).toBe(false);
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: 1, extractionStatus: "failed" }, now)).toBe(false);
    });
});

describe("jobReasonOf", () => {
    it("words only the reasons it knows, and reads anything else as a plain failure", () => {
        expect(jobReasonOf("no_text")).toBe("no_text");
        expect(jobReasonOf("container_failed")).toBe("unavailable");
        expect(jobReasonOf("job_timeout")).toBe("timeout");
        expect(jobReasonOf("__proto__")).toBe("failed");
        expect(jobReasonOf("toString")).toBe("failed");
        expect(jobReasonOf(undefined)).toBe("failed");
        expect(jobReasonOf(42)).toBe("failed");
    });

    it("offers a second try for what the reader's side caused, and for a read the person stopped", () => {
        for (const worker of ["container_failed", "job_timeout", "timeout", "cancelled"]) {
            expect(RETRYABLE_EXTRACTION_REASONS.has(jobReasonOf(worker)), worker).toBe(true);
        }

        for (const worker of ["no_text", "unreadable", "too_many_pages", "too_large", "unsupported_format"]) {
            expect(RETRYABLE_EXTRACTION_REASONS.has(jobReasonOf(worker)), worker).toBe(false);
        }
    });
});
