/**
 * Erasure and export of the suggestion queue.
 *
 * Erasing an account: suggestions against its items go with the items; its own pending ones go; its decided ones keep a header for
 * the item's owner with the account replaced by `deleted-user` and no text; a decision it made keeps the marker as the decider.
 *
 * The export holds what the person wrote, with the suggested text while it exists. The text can pass what a workflow step carries,
 * so the step stores an object under the run's prefix and the file step reads it, as the learned procedures do.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import type { BatchResult } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { deleteProposalBody, findProposalBody } from "./rows";

/** Rows one call of the erasure handles, at most five statements each. */
export const ERASE_PAGE = 6;

/** Suggestions one export query reads, each with its text. */
export const EXPORT_PAGE = 5;

/** The suggested text the export holds, all suggestions together; past it a suggestion is listed without its text. */
export const EXPORT_BODY_BYTES = 8_000_000;

/** The most the stored section can be: the text budget, and a header of a few hundred bytes for every suggestion ever kept. */
export const PROPOSALS_EXPORT_MAX_BYTES = 16 * 1024 * 1024;

export const eraseContentProposalsBatch = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const { page: against } = await ctx.db.contentProposals.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { ownerId: userId } });

    for (const proposal of against) {
        await deleteProposalBody(ctx, proposal._id);
        await ctx.db.delete("contentProposals", proposal._id);
    }

    if (against.length > 0) {
        return { hasMore: true };
    }

    const { page: written } = await ctx.db.contentProposals.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { proposerId: userId } });

    for (const proposal of written) {
        await deleteProposalBody(ctx, proposal._id);

        if (proposal.status === "pending") {
            await ctx.db.delete("contentProposals", proposal._id);
        } else {
            await ctx.db.patch("contentProposals", proposal._id, { bodyDeleteAt: 0, proposerId: DELETED_USER_MARKER });
        }
    }

    if (written.length > 0) {
        return { hasMore: true };
    }

    const { page: decided } = await ctx.db.contentProposals.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { decidedBy: userId } });

    for (const proposal of decided) {
        await ctx.db.patch("contentProposals", proposal._id, { decidedBy: DELETED_USER_MARKER });
    }

    return { hasMore: decided.length > 0 };
};

export const eraseContentProposals = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => await eraseContentProposalsBatch(ctx, userId));

export const listProposalsForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    createdAt: v.number(),
                    decidedAt: v.optional(v.number()),
                    itemId: v.string(),
                    itemKind: v.string(),
                    status: v.string(),
                    suggestion: v.optional(v.string()),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const result = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            cursor,
            limit: EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { proposerId: userId },
        });
        const page = await Promise.all(
            result.page.map(async (proposal) => {
                const body = await findProposalBody(ctx, proposal._id);

                return {
                    createdAt: proposal.createdAt,
                    itemId: proposal.itemId,
                    itemKind: proposal.kind,
                    status: proposal.status,
                    ...(proposal.decidedAt !== undefined && { decidedAt: proposal.decidedAt }),
                    ...(body && { suggestion: body.body }),
                };
            }),
        );

        return { continueCursor: result.continueCursor, isDone: result.isDone, page };
    });

/** Where a run's suggestions are stored for the export file: under its browser prefix, deleted with the browser pages. */
export const contentProposalsExportKey = (prefix: string): string => `${prefix}content-proposals.json`;

type ExportedProposal = Record<string, unknown> & { suggestion?: string };

export const storeContentProposalsExport = internalAction
    .input({ key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The suggestions belong under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const rows: ExportedProposal[] = [];
        let cursor: string | null = null;
        let textLeft = EXPORT_BODY_BYTES;

        do {
            const result: { continueCursor: string | null; isDone: boolean; page: ExportedProposal[] } = await ctx.runQuery(
                internal.content_proposals.gdpr.listProposalsForExport,
                { cursor, userId },
            );

            for (const { suggestion, ...row } of result.page) {
                const bytes = suggestion === undefined ? 0 : new TextEncoder().encode(suggestion).length;

                if (suggestion !== undefined && bytes <= textLeft) {
                    textLeft -= bytes;
                    rows.push({ ...row, suggestion: JSON.parse(suggestion) as never });
                } else {
                    rows.push({ ...row, ...(suggestion !== undefined && { suggestionOmitted: true }) });
                }
            }

            cursor = result.isDone ? null : result.continueCursor;
        } while (cursor !== null);

        if (rows.length === 0) {
            return { stored: false };
        }

        const blob = new Blob([JSON.stringify(rows)], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: PROPOSALS_EXPORT_MAX_BYTES,
            }),
        );
        // A run that stopped while the object was written leaves none behind.
        await stopIfRunStopped();

        return { stored: true };
    });
