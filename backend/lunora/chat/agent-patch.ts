/**
 * The patch of ONE coding agent's reply, for a client that reads its pages without them (`getThreadUIMessages`, `withoutPatches`). The
 * chat's owner only: a person it is shared with, an organization reader and a public link's reader are refused. A chat in the trash or
 * being deleted is not found, and a locked one needs its proof. The patch holds the person's own files: it goes into no log or error.
 */
import { v } from "lunorash/server";

import { readHostChanges } from "../acp/lib/changes";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { authQuery, rateLimit } from "../lib/crpc";
import { throwThreadNotFound, throwUnauthorized } from "../lib/error-helpers";
import { throwThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";

export const getAgentPatch = authQuery
    .input({
        /** The row the page named (`hostChanges.patchRowId`): a message on screen can be made of several rows. */
        messageId: v.id("messages"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .use(rateLimit("library/read"))
    // No patch: the reply has none, or it was too large to keep.
    .output(v.object({ patch: v.optional(v.string()) }))
    .query(async ({ args: { messageId, threadId, unlockProof }, ctx }) => {
        const access = await resolveThreadReadAccess(ctx, threadId, ctx.user.userId, unlockProof);

        if (!access || access.thread.deleted === true || access.thread.deletingAt !== undefined) {
            return throwThreadNotFound(threadId);
        }

        if (access.kind === "locked") {
            return throwThreadLocked();
        }

        if (access.kind !== "full" || access.via !== "owner") {
            return throwUnauthorized("Access denied to this thread");
        }

        const row = await ctx.db.get("messages", messageId);

        if (!row || row.threadId !== threadId) {
            return throwThreadNotFound(threadId);
        }

        const patch = (row.message as { role?: unknown } | undefined)?.role === "assistant" ? readHostChanges(row.providerMetadata)?.patch : undefined;

        return typeof patch === "string" ? { patch } : {};
    });
