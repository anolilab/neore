/**
 * Chat attachment uploads — the bytes go straight from the browser to storage.
 *
 * 1. The browser sends the file over TUS to the upload route
 *    (`lib/upload-route.ts`), which stores it under a staging key in the
 *    caller's own prefix (`uploads/<userId>/<uploadId>`,
 *    `lib/chat-upload-staging.ts`) and refuses a declared type off the
 *    allowlist or a declared size over its kind's limit.
 * 2. {@link finalizeChatUpload} reads what actually arrived, checks its real
 *    size, type and leading bytes, and stores it under its own key through
 *    `lib/staged-copy.ts` (dedupe into `chatFiles`, a `chatFileAccess` grant for
 *    the caller; a file over one part is streamed, never held whole), then
 *    deletes the staging object. It returns the `chatFiles` id
 *    that `/chat/start`'s `fileIds` and extraction already take.
 *
 * The bytes never ride in an RPC body: Lunora caps that at 1 MiB, which is what
 * kept attachments under ~750 KB before.
 *
 * A staging object nobody finalizes is deleted by a reap the upload route
 * schedules when the upload is created and, as a backstop, by the shard
 * housekeeping sweep ({@link sweepStagedChatUploads}). The logic lives in
 * `lib/chat-upload.ts`.
 */
import { v } from "lunorash/server";

import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/internal";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { fileGatedByLockedChat } from "./agent/files";
import { finalizeStagedUpload, purgeStagedUploads } from "./lib/chat-upload";
import { finalizeStagedReferenceMedia } from "./lib/reference-media-upload";
import { authAction, authMutation, authQuery, rateLimit } from "./lib/crpc";
import { RETRYABLE_EXTRACTION_REASONS, extractionReasonOf, isStalePending } from "./lib/extraction-reason";
import { vExtractionReason } from "./lib/extraction-reason-validator";
import { displayUrlExpiresInSeconds } from "./lib/storage-ref";
import { currentUserShard } from "./lib/shard-context";
import { MAX_LENGTH } from "./lib/validators";

/**
 * Turn an uploaded staging object into a chat file the caller may attach.
 *
 * The caller names only the `uploadId`; the key is rebuilt under the CALLER's
 * own staging prefix, so another user's upload is not addressable — it answers
 * exactly like a missing one.
 */
export const finalizeChatUpload = authAction
    .use(rateLimit("chat/attachmentUpload"))
    .input({
        filename: v.string().max(MAX_LENGTH.short),
        uploadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ fileId: v.id("chatFiles"), url: v.string() }))
    .action(async ({ args, ctx }) => {
        const finalized = await finalizeStagedUpload(ctx, ctx.user.userId, args);

        // The file id only: the filename is user-chosen and stays out of the logs.
        ctx.log.event("file.finalize_chat_upload", { fileId: finalized.fileId });

        return finalized;
    });

/**
 * Turn a reference-media upload (`purpose=reference-media`) into a chat file a
 * workflow media node can point at. Same staging key rule as
 * {@link finalizeChatUpload}; the bytes are checked against the reference
 * allowlist and caps, not the chat ones (`lib/reference-media-upload.ts`).
 */
export const finalizeReferenceMedia = authAction
    .use(rateLimit("chat/attachmentUpload"))
    .input({
        filename: v.string().max(MAX_LENGTH.short),
        uploadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ fileId: v.id("chatFiles"), url: v.string() }))
    .action(async ({ args, ctx }) => {
        const finalized = await finalizeStagedReferenceMedia(ctx, ctx.user.userId, args);

        ctx.log.event("file.finalize_reference_media", { fileId: finalized.fileId });

        return finalized;
    });

/**
 * Where a just-uploaded attachment's text extraction stands, for the chip that
 * shows "reading document…" until it lands — a message sent earlier gets the
 * raw file instead of its text. `null` for a file the caller holds no
 * `chatFileAccess` grant for, exactly like one that does not exist; extracted
 * text itself is never returned.
 */
export const getChatFileExtraction = authQuery
    .input({
        fileId: v.id("chatFiles"),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.union(
            v.null(),
            v.object({
                /** Why a `failed` extraction failed (a row from before reasons existed reads `failed`). */
                reason: v.optional(vExtractionReason),
                status: v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("unsupported")),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const grant = await ctx.db.chatFileAccess.findFirst({ where: { fileId: args.fileId, userId: ctx.user.userId } });

        if (!grant || (await fileGatedByLockedChat(ctx, { ...args, unlockProof: args.unlockProof, userId: ctx.user.userId }))) {
            return null;
        }

        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        // A run that was never scheduled (a commit failed after the global write) leaves `pending` for good: past five minutes it reads as an
        // unavailable reader, so the chip offers "Try again".
        if (isStalePending(file, Date.now())) {
            return { reason: "unavailable" as const, status: "failed" as const };
        }

        return file.extractionStatus === "failed"
            ? { reason: extractionReasonOf(file.extractionReason), status: "failed" as const }
            : { status: file.extractionStatus ?? ("pending" as const) };
    });

/**
 * Take a failed file back to `pending` in one conditional write (a double click gets `false`) and schedule its extraction. `chatFiles` is
 * `.global()`, so the write is not undone with the mutation: when the scheduler refuses, the failure is put back, so the chip is not
 * left reading a run that was never scheduled, and the error goes on to the caller.
 */
export const startReadingAgain = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    file: { _id: string; extractionPendingAt?: number; extractionStatus?: string; mediaType: string; storageId: string },
    now: number,
): Promise<boolean> => {
    // From `failed`, or from a `pending` that has gone stale (it is shown as failed): the write names the state it read.
    const patch = { extractionPendingAt: now, extractionStatus: "pending" as const };
    const { applied } =
        file.extractionStatus === "pending" && file.extractionPendingAt !== undefined
            ? await ctx.db.patchIf("chatFiles", file._id as Id<"chatFiles">, {
                  patch,
                  where: { discardingAt: null, extractionPendingAt: file.extractionPendingAt, extractionStatus: "pending" },
              })
            : await ctx.db.patchIf("chatFiles", file._id as Id<"chatFiles">, { patch, where: { discardingAt: null, extractionStatus: "failed" } });

    if (!applied) {
        return false;
    }

    try {
        await ctx.scheduler.runAfter(0, internal.agent.extraction.extractDocumentText, {
            fileId: file._id as Id<"chatFiles">,
            mediaType: file.mediaType,
            storageId: file.storageId,
        });
    } catch (error) {
        await ctx.db.patch("chatFiles", file._id as Id<"chatFiles">, { extractionReason: "unavailable", extractionStatus: "failed" });

        throw error;
    }

    return true;
};

/**
 * Read a chat attachment again after a failure that was the reader's, not the file's (`timeout`, `unavailable`). Only the holder of
 * a `chatFileAccess` grant may ask, and only for a file whose last try failed for such a reason: the row goes back to `pending` in one
 * conditional write, so a double click schedules one run. Answers whether a run was scheduled.
 */
export const retryChatFileExtraction = authMutation
    .use(rateLimit("chat/attachmentUpload"))
    .input({
        fileId: v.id("chatFiles"),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const grant = await ctx.db.chatFileAccess.findFirst({ where: { fileId: args.fileId, userId: ctx.user.userId } });

        if (!grant || (await fileGatedByLockedChat(ctx, { ...args, unlockProof: args.unlockProof, userId: ctx.user.userId }))) {
            return false;
        }

        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (
            !file ||
            file.discardingAt !== undefined ||
            !(
                isStalePending(file, ctx.now) ||
                (file.extractionStatus === "failed" && RETRYABLE_EXTRACTION_REASONS.has(extractionReasonOf(file.extractionReason)))
            )
        ) {
            return false;
        }

        return await startReadingAgain(ctx, file, ctx.now);
    });

/**
 * A short-lived display URL for a chat file the caller holds a grant for. Used by
 * features that keep a file reference rather than the URL (a workflow image node),
 * because a signed URL expires. `null` for a file without a grant, like one that
 * does not exist.
 */
export const getChatFileImageUrl = authQuery
    .input({
        fileId: v.id("chatFiles"),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => {
        const grant = await ctx.db.chatFileAccess.findFirst({ where: { fileId: args.fileId, userId: ctx.user.userId } });

        if (!grant || (await fileGatedByLockedChat(ctx, { ...args, unlockProof: args.unlockProof, userId: ctx.user.userId }))) {
            return null;
        }

        const file = await ctx.db.chatFiles.findFirst({ where: { _id: args.fileId } });

        if (!file) {
            return null;
        }

        // lunora-advisor-exempt storage_key_from_user_args -- the key is the stored `storageId` of a file the caller holds a `chatFileAccess` grant on (read by `ctx.user.userId` above), never request input
        return await ctx.storage.getSignedUrl(file.storageId, { expiresInSeconds: displayUrlExpiresInSeconds() });
    });

/**
 * Housekeeping backstop for the per-key reap: on a user's shard, schedule a
 * purge of that user's stale staging objects. A mutation, as every shard sweep
 * is (`lib/shard-housekeeping.ts`); the delete itself needs an action.
 */
export const sweepStagedChatUploads = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (userId) {
            await ctx.scheduler.runAfter(0, internal.file.purgeStagedChatUploads, { userId });
        }

        return null;
    });

/** Deletes `userId`'s staging objects and abandoned upload state older than the staging TTL. */
export const purgeStagedChatUploads = internalAction
    .input({ userId: v.string() })
    .output(v.object({ deleted: v.number() }))
    .action(async ({ args, ctx }) => {
        return { deleted: await purgeStagedUploads(ctx.storage, args.userId, Date.now()) };
    });
