/**
 * Document/Artifact operations.
 * Supports text (markdown), code, sheet (CSV), and image (base64) documents
 * created and edited by AI tools during chat.
 */
import { LunoraError, type Infer, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { authMutation, query, rateLimit } from "../lib/crpc";
import { getAuthUserIdentity } from "../auth";
import { assert } from "../lib/error-helpers";
import { withoutUndefined } from "../lib/patch";
import { orgReaderDocument } from "./org-reader-projection";
import { meetsThreadPermission, resolveThreadReadAccess } from "./thread-read-access";
import { isLockedWithoutProof } from "./thread-passcode";
import { throwThreadLocked } from "../lib/thread-lock";
import { assertJsonWithinLimit, MAX_LENGTH, vJsonValue } from "../lib/validators";
import { markOthersWords } from "./others-words";

const vDocumentKind = v.union(v.literal("text"), v.literal("code"), v.literal("sheet"), v.literal("image"), v.literal("design"));

export const vDocumentDoc = v.object({
    _creationTime: v.number(),
    _id: v.string(),
    // Whether the caller may save it: the author, with the thread's write grant. Set by `getDocument` only.
    canEdit: v.optional(v.boolean()),
    content: v.optional(v.string()),
    contentJson: v.optional(v.any()),
    kind: vDocumentKind,
    language: v.optional(v.string()),
    messageId: v.optional(v.string()),
    // Whether the caller owns the document's thread, so the document sits on their own shard (where a page can be made from it).
    ownsThread: v.optional(v.boolean()),
    status: v.optional(v.union(v.literal("idle"), v.literal("streaming"))),
    threadId: v.string(),
    title: v.string(),
    // The author. Absent for an organization reader (`org-reader-projection.ts`).
    userId: v.optional(v.string()),
    version: v.number(),
});

export type DocumentDoc = Infer<typeof vDocumentDoc>;

const publicDocument = (documentRow: Doc<"documents">): DocumentDoc => {
    return {
        _creationTime: documentRow._creationTime,
        _id: documentRow._id,
        content: documentRow.content ?? undefined,
        contentJson: documentRow.contentJson ?? undefined,
        kind: documentRow.kind as "text" | "code" | "sheet" | "image" | "design",
        language: documentRow.language ?? undefined,
        messageId: documentRow.messageId ?? undefined,
        status: documentRow.status as "idle" | "streaming" | undefined,
        threadId: documentRow.threadId,
        title: documentRow.title,
        userId: documentRow.userId,
        version: documentRow.version,
    };
};

export const getDocument = query
    .input({
        documentId: v.id("documents"),
        // The document's thread. With it, the call routes to the thread's owner's shard and a member reads through the thread's grant.
        // Without it (a document opened outside a chat), only the author reads it, on the caller's own shard, and only while the
        // thread still admits the author.
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(v.union(vDocumentDoc, v.null())))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return null;
        }

        if (args.threadId !== undefined) {
            // The grant is read first: it admits the thread's rows to this request. A locked thread answers THREAD_LOCKED to its
            // owner until the proof is given.
            const access = await resolveThreadReadAccess(ctx, args.threadId, identity.userId, args.unlockProof, { primary: true });

            if (access?.kind === "locked") {
                return throwThreadLocked();
            }

            if (access?.kind !== "full" || !meetsThreadPermission(access.permission, "read")) {
                return null;
            }

            const documentRow = await ctx.db.get("documents", args.documentId);

            if (documentRow && documentRow.threadId === args.threadId) {
                const shown = access.via === "organization" ? orgReaderDocument(publicDocument(documentRow)) : publicDocument(documentRow);

                return {
                    ...shown,
                    canEdit: documentRow.userId === identity.userId && meetsThreadPermission(access.permission, "write"),
                    ownsThread: access.thread.userId === identity.userId,
                };
            }

            // A card whose chat was cloned into a branch, or made before its thread was carried, names another chat: the author reads it
            // through the author path below, as before.
        }

        const authoredRow = await ctx.db.get("documents", args.documentId);

        if (!authoredRow || authoredRow.userId !== identity.userId) {
            return null;
        }

        const access = await resolveThreadReadAccess(ctx, authoredRow.threadId, identity.userId, args.unlockProof, { primary: true });

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        if (access?.kind !== "full" || !meetsThreadPermission(access.permission, "read")) {
            return null;
        }

        return {
            ...publicDocument(authoredRow),
            canEdit: meetsThreadPermission(access.permission, "write"),
            ownsThread: access.thread.userId === identity.userId,
        };
    });

/** Internal: a locked thread's document is skipped (null) without its proof. */
export const getDocumentInternal = internalQuery
    .input({ documentId: v.id("documents"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.from(v.union(vDocumentDoc, v.null())))
    .query(async ({ args, ctx }) => {
        const documentRow = await ctx.db.get("documents", args.documentId);

        if (!documentRow || (await isLockedWithoutProof(ctx, documentRow.threadId, args.unlockProof))) {
            return null;
        }

        return publicDocument(documentRow);
    });

export const getDocumentsByThread = query
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.from(v.array(vDocumentDoc)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        // A thread's documents are readable by whoever holds its read grant, as its messages are.
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity.userId, args.unlockProof, { primary: true });

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        if (access?.kind !== "full" || !meetsThreadPermission(access.permission, "read")) {
            return [];
        }

        const docs = await ctx.db
            .query("documents")
            .withIndex("by_threadId_and_kind", (q) => q.eq("threadId", args.threadId))
            .take(200);

        return docs.map((item) => (access.via === "organization" ? orgReaderDocument(publicDocument(item)) : publicDocument(item)));
    });

export const getDocumentByMessage = query
    .input({ messageId: v.string().max(MAX_LENGTH.id), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.from(v.union(vDocumentDoc, v.null())))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return null;
        }

        const documentRow = await ctx.db
            .query("documents")
            .withIndex("by_messageId", (q) => q.eq("messageId", args.messageId))
            .first();

        if (!documentRow || documentRow.userId !== identity.userId) {
            return null;
        }

        if (await isLockedWithoutProof(ctx, documentRow.threadId, args.unlockProof)) {
            return throwThreadLocked();
        }

        return publicDocument(documentRow);
    });

export const createDocument = internalMutation
    .input({
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        kind: vDocumentKind,
        language: v.optional(v.string()),
        messageId: v.optional(v.string()),
        threadId: v.id("threads"),
        title: v.string(),
        userId: v.string(),
    })
    .output(v.from(vDocumentDoc))
    .mutation(async ({ args, ctx }) => {
        const insertedId = await ctx.db.insert("documents", {
            ...args,
            status: "idle",
            version: 1,
        });
        const documentId = insertedId as Id<"documents">;

        const documentRow = await ctx.db.get("documents", documentId);

        assert(documentRow, `Document ${documentId} not found after creation`);

        return publicDocument(documentRow);
    });

export const updateDocument = authMutation
    .use(rateLimit("documents/update"))
    .input({
        commit: v.optional(v.object({ changes: v.number(), timestamp: v.number() })),
        content: v.optional(v.string().max(MAX_LENGTH.document)),
        contentJson: v.optional(vJsonValue),
        documentId: v.id("documents"),
        language: v.optional(v.string().max(MAX_LENGTH.short)),
        // The document's thread, when the caller knows it: a document in a shared thread is stored on the thread owner's shard, and the
        // save routes there by this id.
        threadId: v.optional(v.id("threads")),
        title: v.optional(v.string().max(MAX_LENGTH.long)),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(vDocumentDoc))
    .mutation(async ({ args, ctx }) => {
        assertJsonWithinLimit(args.contentJson, "contentJson");
        assertJsonWithinLimit(args.commit, "commit");
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            throw new LunoraError("UNAUTHORIZED", "Not authenticated");
        }

        const documentRow = await ctx.db.get("documents", args.documentId);

        assert(documentRow, `Document ${args.documentId} not found`);

        // The thread id only routes the call. A card cloned into a branch or made before its thread was carried names another chat, and the
        // checks below use the document's own thread (its lock and the author's write grant), so such a card saves as before.

        if (documentRow.userId !== identity.userId) {
            throw new LunoraError("FORBIDDEN", "Forbidden");
        }

        if (await isLockedWithoutProof(ctx, documentRow.threadId, args.unlockProof)) {
            throwThreadLocked();
        }

        // Authorship alone is not enough: a save needs the thread's write grant now, so a removed or read-only collaborator cannot write.
        // Read from the primary: a replica still holding a revoked grant must not let the save through.
        const access = await resolveThreadReadAccess(ctx, documentRow.threadId, identity.userId, args.unlockProof, { primary: true });

        if (access?.kind !== "full" || !meetsThreadPermission(access.permission, "write")) {
            throw new LunoraError("FORBIDDEN", "Forbidden");
        }

        // A document a session that is not the owner's own edits (an admin acting as them, a browser extension's grant) holds words the chat's
        // runs read back: the chat is marked in the same write (`agent/others-words.ts`).
        if (await callerSessionNotOwn(ctx)) {
            await markOthersWords(ctx, documentRow.threadId, ctx.now);
        }

        const patch: Partial<Doc<"documents">> = {};

        if (args.title !== undefined) {
            patch.title = args.title;
        }

        if (args.content !== undefined) {
            patch.content = args.content;
        }

        if (args.contentJson !== undefined) {
            patch.contentJson = args.contentJson;
        }

        if (args.language !== undefined) {
            patch.language = args.language;
        }

        // Snapshot current state into documentVersions before overwriting content.
        // Record the actual modifier (identity.userId), not the document owner — so
        // co-editors with shared access remain attributable in the audit trail.
        if (args.content !== undefined || args.contentJson !== undefined) {
            await ctx.db.insert("documentVersions", {
                commit: args.commit,
                content: documentRow.content,
                contentJson: documentRow.contentJson,
                createdAt: ctx.now,
                documentId: args.documentId,
                userId: identity.userId,
                version: documentRow.version,
            });
            patch.version = documentRow.version + 1;
        }

        await ctx.db.patch("documents", args.documentId, withoutUndefined(patch));
        const updated = await ctx.db.get("documents", args.documentId);

        assert(updated, `Document ${args.documentId} not found after update`);

        ctx.log.event("agent.update_document", {
            documentId: args.documentId,
            hasContent: args.content !== undefined,
            hasContentJson: args.contentJson !== undefined,
            hasTitle: args.title !== undefined,
            version: updated.version,
        });

        return publicDocument(updated);
    });

export const updateDocumentInternal = internalMutation
    .input({
        callerThreadId: v.optional(v.string()),
        commit: v.optional(v.any()),
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        documentId: v.id("documents"),
        language: v.optional(v.string()),
        messageId: v.optional(v.string()),
        status: v.optional(v.union(v.literal("idle"), v.literal("streaming"))),
        title: v.optional(v.string()),
    })
    .output(v.from(vDocumentDoc))
    .mutation(async ({ args, ctx }) => {
        const documentRow = await ctx.db.get("documents", args.documentId);

        assert(documentRow, `Document ${args.documentId} not found`);

        // If callerThreadId is provided, verify the document belongs to that thread
        if (args.callerThreadId && documentRow.threadId && documentRow.threadId !== args.callerThreadId) {
            throw new LunoraError("FORBIDDEN", "Cannot update document: it belongs to a different thread");
        }

        const patch: Partial<Doc<"documents">> = {};

        if (args.title !== undefined) {
            patch.title = args.title;
        }

        if (args.content !== undefined) {
            patch.content = args.content;
        }

        if (args.contentJson !== undefined) {
            patch.contentJson = args.contentJson;
        }

        if (args.language !== undefined) {
            patch.language = args.language;
        }

        if (args.messageId !== undefined) {
            patch.messageId = args.messageId;
        }

        if (args.status !== undefined) {
            patch.status = args.status;
        }

        // Snapshot current state into documentVersions before overwriting content
        if (args.content !== undefined || args.contentJson !== undefined) {
            await ctx.db.insert("documentVersions", {
                commit: args.commit,
                content: documentRow.content,
                contentJson: documentRow.contentJson,
                createdAt: ctx.now,
                documentId: args.documentId,
                userId: documentRow.userId,
                version: documentRow.version,
            });
            patch.version = documentRow.version + 1;
        }

        await ctx.db.patch("documents", args.documentId, withoutUndefined(patch));
        const updated = await ctx.db.get("documents", args.documentId);

        assert(updated, `Document ${args.documentId} not found after update`);

        ctx.log.event("agent.update_document", {
            documentId: args.documentId,
            hasContent: args.content !== undefined,
            hasContentJson: args.contentJson !== undefined,
            hasTitle: args.title !== undefined,
            version: updated.version,
        });

        return publicDocument(updated);
    });

export const deleteDocument = internalMutation
    .input({ documentId: v.id("documents") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const documentRow = await ctx.db.get("documents", args.documentId);

        assert(documentRow, `Document ${args.documentId} not found`);
        await ctx.db.delete("documents", args.documentId);

        // A document pin names the document: drop the thread's pins that name it, so none is left pointing at nothing. The pins of a
        // thread sit on the same shard as its documents.
        const pins = await ctx.db
            .query("threadPins")
            .withIndex("by_thread_and_document", (q) => q.eq("threadId", documentRow.threadId).eq("documentId", args.documentId))
            .collect();

        for (const pin of pins) {
            await ctx.db.delete("threadPins", pin._id);
        }

        return null;
    });
