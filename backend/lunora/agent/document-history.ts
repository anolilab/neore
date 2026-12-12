/**
 * Document version history queries.
 * Reads from the `documentVersions` table (explicit snapshots created on each update).
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { query } from "../lib/crpc";
import { getAuthUserIdentity } from "../auth";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { orgReaderDocument } from "./org-reader-projection";
import { meetsThreadPermission, resolveThreadReadAccess } from "./thread-read-access";

/**
 * The document a history read is about, or `null`. With its thread, the read goes through the thread's read grant, so a member reads the
 * history of a document they can read; the call routes to the thread owner's shard by that id. Without one, only the author reads, and
 * only while the thread still admits them.
 */
const historyDocument = async (
    ctx: QueryCtx,
    args: { documentId: Id<"documents">; threadId?: Id<"threads">; unlockProof?: string | null },
    userId: string,
): Promise<{ organization: boolean; row: Doc<"documents"> } | null> => {
    if (args.threadId !== undefined) {
        const access = await resolveThreadReadAccess(ctx, args.threadId, userId, args.unlockProof, { primary: true });

        if (access?.kind !== "full" || !meetsThreadPermission(access.permission, "read")) {
            return null;
        }

        const row = await ctx.db.get("documents", args.documentId);

        if (row && row.threadId === args.threadId) {
            return { organization: access.via === "organization", row };
        }

        // A card from a branched chat, or from before its thread was carried, names another chat: the author path below reads it, as the
        // document read does.
    }

    const row = await ctx.db.get("documents", args.documentId);

    if (!row || row.userId !== userId) {
        return null;
    }

    const access = await resolveThreadReadAccess(ctx, row.threadId, userId, args.unlockProof, { primary: true });

    return access?.kind === "full" && meetsThreadPermission(access.permission, "read") ? { organization: false, row } : null;
};

export const listVersions = query
    .input({
        documentId: v.id("documents"),
        limit: v.optional(v.number()),
        // The document's thread: the read routes to its owner's shard and goes through the thread's grant (see `historyDocument`).
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.array(
            v.object({
                createdAt: v.number(),
                hasCommit: v.boolean(),
                userId: v.optional(v.string()),
                version: v.number(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        const admitted = await historyDocument(ctx, args, identity.userId);

        if (!admitted) {
            return [];
        }

        const limit = args.limit ?? 50;

        // Past row-level security: the versions of a document are read by whoever `historyDocument` admitted, not only by their author.
        const versions = await systemDb(ctx)
            .query("documentVersions")
            .withIndex("by_documentId_version", (q) => q.eq("documentId", args.documentId))
            .order("desc")
            .take(limit);

        return versions.map((version) => {
            const shown = {
                createdAt: version.createdAt,
                hasCommit: version.commit != null,
                userId: version.userId,
                version: version.version,
            };

            return admitted.organization ? orgReaderDocument(shown) : shown;
        });
    });

export const getVersion = query
    .input({
        documentId: v.id("documents"),
        // The document's thread, as in `listVersions`.
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        version: v.number(),
    })
    .output(
        v.union(
            v.object({
                commit: v.optional(v.any()),
                content: v.optional(v.string()),
                contentJson: v.optional(v.any()),
                createdAt: v.number(),
                userId: v.optional(v.string()),
                version: v.number(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return null;
        }

        const admitted = await historyDocument(ctx, args, identity.userId);

        if (!admitted) {
            return null;
        }

        // Past row-level security, for the same reason as `listVersions`: the access decision was made in `historyDocument`.
        const entry = await systemDb(ctx)
            .query("documentVersions")
            .withIndex("by_documentId_version", (q) => q.eq("documentId", args.documentId).eq("version", args.version))
            .first();

        if (!entry) {
            return null;
        }

        const shown = {
            commit: entry.commit ?? undefined,
            content: entry.content ?? undefined,
            contentJson: entry.contentJson ?? undefined,
            createdAt: entry.createdAt,
            userId: entry.userId,
            version: entry.version,
        };

        return admitted.organization ? orgReaderDocument(shown) : shown;
    });
