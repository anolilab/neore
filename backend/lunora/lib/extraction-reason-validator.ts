import { v } from "lunorash/server";

/**
 * `chatFiles.extractionReason` (`lib/extraction-reason.ts#EXTRACTION_REASONS`). Spelled out literal by literal: codegen reads a
 * validator statically, and a mapped union would type a procedure's result `unknown`.
 */
export const vExtractionReason = v.union(
    v.literal("too_large"),
    v.literal("too_many_pages"),
    v.literal("unsupported"),
    v.literal("unreadable"),
    v.literal("no_text"),
    v.literal("scanned"),
    v.literal("timeout"),
    v.literal("unavailable"),
    v.literal("failed"),
    v.literal("cancelled"),
);
