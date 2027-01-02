/**
 * The per-user knowledge-base quota: how many files, and how many bytes in
 * total. Every file an add schedules is fetched or read, parsed, chunked,
 * embedded and summarised, and its object sits in R2 — so the rate limits,
 * which only pace adds, need a ceiling on what accumulates. Checked by every
 * insert of a `knowledgeFiles` row (`addFile`, `addDocuments`, `addUrl`,
 * `finalizeKnowledgeUpload`).
 *
 * A URL's size is unknown until it is fetched (it is stored as 0, then the
 * text's length), so URLs count toward the file limit only when added.
 *
 * An upload under way counts too: its TUS create writes a
 * `knowledgeUploadReservations` row of the declared size, which its finalize
 * turns into the file's row, so bytes in R2 are never outside the quota.
 */
import { LunoraError } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getUserTier } from "../lib/rate-limiter";

export type KnowledgeTier = "free" | "premium";

export const KNOWLEDGE_QUOTA: Record<KnowledgeTier, { maxBytes: number; maxFiles: number }> = {
    free: { maxBytes: 100 * 1024 * 1024, maxFiles: 300 },
    premium: { maxBytes: 10 * 1024 * 1024 * 1024, maxFiles: 3000 },
};

/** The quota tier of a session user — the rate limiter's tier, so a paid plan gets the larger quota. */
export const knowledgeTierOf = (user: Parameters<typeof getUserTier>[0]): KnowledgeTier => (getUserTier(user) === "premium" ? "premium" : "free");

export const KNOWLEDGE_QUOTA_EXCEEDED = "KNOWLEDGE_QUOTA_EXCEEDED";

/** Why adding `adding` would take a user holding `used` past `quota`, or `undefined` when it fits. Pure. */
export const knowledgeQuotaProblem = (
    used: { bytes: number; files: number },
    adding: { bytes: number; files: number },
    quota: { maxBytes: number; maxFiles: number },
): string | undefined => {
    if (used.files + adding.files > quota.maxFiles) {
        return `Your knowledge base can hold at most ${String(quota.maxFiles)} files. Remove some before adding more.`;
    }

    if (used.bytes + adding.bytes > quota.maxBytes) {
        const megabytes = quota.maxBytes / 1024 / 1024;
        // Unrounded, so a ceiling of one and a half gigabytes never reads as two.
        const size = megabytes < 1024 ? `${String(megabytes)} MB` : `${String(megabytes / 1024)} GB`;

        return `Your knowledge base can hold at most ${size}. Remove some files before adding more.`;
    }

    return undefined;
};

/**
 * What `userId` holds against `tier`'s quota: their files and their open upload reservations. Reads at most `maxFiles + 1` rows of each —
 * the owner's own, on their shard.
 */
export const knowledgeUsage = async (
    ctx: Pick<MutationCtx | QueryCtx, "db">,
    userId: string,
    tier: KnowledgeTier,
): Promise<{ bytes: number; files: number }> => {
    const quota = KNOWLEDGE_QUOTA[tier];
    const rows = await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId))
        .take(quota.maxFiles + 1);
    const reservations = await ctx.db
        .query("knowledgeUploadReservations")
        .withIndex("by_userId_uploadId", (q) => q.eq("userId", userId))
        .take(quota.maxFiles + 1);

    return {
        bytes: rows.reduce((total, row) => total + Math.max(0, row.size), 0) + reservations.reduce((total, row) => total + Math.max(0, row.bytes), 0),
        files: rows.length + reservations.length,
    };
};

/** Throws when adding `adding` would exceed `userId`'s quota. */
export const assertKnowledgeQuota = async (
    ctx: Pick<MutationCtx, "db">,
    userId: string,
    tier: KnowledgeTier,
    adding: { bytes: number; files: number },
): Promise<void> => {
    const problem = knowledgeQuotaProblem(await knowledgeUsage(ctx, userId, tier), adding, KNOWLEDGE_QUOTA[tier]);

    if (problem) {
        throw new LunoraError("FORBIDDEN", problem, { data: { code: KNOWLEDGE_QUOTA_EXCEEDED, message: problem } });
    }
};
