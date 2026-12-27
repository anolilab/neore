import { describe, expect, it } from "vitest";

import {
    classifyParserAnswer,
    extractionMessageFor,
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
        // A row no job read keeps the parser's own wording, as on main; a row a job read names no number, since the job's limits are other ones.
        expect(extractionFailureNote("report.pdf", "too_many_pages")).toBe("report.pdf could not be read: it has more than 600 pages");
        expect(extractionFailureNote("report.pdf", "too_large")).toBe("report.pdf could not be read: it is larger than 25 MB");
        expect(extractionFailureNote("report.pdf", "too_many_pages", true)).toBe("report.pdf could not be read: it has too many pages");
        expect(extractionFailureNote("report.pdf", "too_large", true)).toBe("report.pdf could not be read: it is too large");
        expect(extractionFailureNote("report.pdf", "no_text", true)).toBe("report.pdf could not be read: it contains no text");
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

    it("does not call a row stale for a job that was given up: the parser is reading it, and has its own limits", () => {
        expect(isStalePending({ extractionJobId: "abandoned:j", extractionPendingAt: now - 10 * STALE_JOB_MS, extractionStatus: "processing" }, now)).toBe(
            false,
        );
        expect(isStalePending({ extractionJobId: "abandoned:j", extractionProgress: { updatedAt: 1 }, extractionStatus: "processing" }, now)).toBe(false);
    });

    it("does not call a finished or failed job stale", () => {
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: 1, extractionStatus: "completed" }, now)).toBe(false);
        expect(isStalePending({ extractionJobId: "j", extractionPendingAt: 1, extractionStatus: "failed" }, now)).toBe(false);
    });
});

describe("extractionMessageFor", () => {
    it("words the limits of the reader that failed: a job's, never the Worker parser's", () => {
        expect(extractionMessageFor("too_large", true)).toBe("This document is larger than 2 GB, so its text could not be read.");
        expect(extractionMessageFor("too_many_pages", true)).toContain("more than 20000 pages");
        expect(extractionMessageFor("too_large", false)).toBe(EXTRACTION_MESSAGES.too_large);
        expect(extractionMessageFor("no_text", true)).toBe(EXTRACTION_MESSAGES.no_text);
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
