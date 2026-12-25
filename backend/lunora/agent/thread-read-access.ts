import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx as ActionContext, QueryCtx as QueryContext } from "../_generated/server";
import { throwThreadNotFound } from "../lib/error-helpers";
import { admitThread, systemDb } from "../lib/rls/scope";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";

import { isUnlockProofValid } from "./thread-passcode";
import { findLiveGrant } from "./live-grant";
import { orgReaderThread } from "./org-reader-thread";
import { orgShareAdmitsReader } from "./org-share-read";

/**
 * Who may read a thread's raw message rows through a CLIENT-reachable procedure.
 *
 * The owner, a member invited through `chat/sharing.ts` whose grant has not
 * expired, or (read only) a member of the organization the owner shared the chat with
 * (`agent/org-share.ts`). `isPublic` deliberately grants nothing here: the public surface of a
 * shared thread is `chat_sharing.getPublicThread`, keyed by the share token and
 * projected to an allow-list. Treating `isPublic` as a read grant on raw rows
 * let any signed-in caller holding a thread id read user ids, provider metadata
 * and tool payloads of every public thread.
 */
export interface ThreadReadAccessInput {
    /** The caller's `threadAccess` row for this thread, if any. */
    access: { expiresAt?: number } | null | undefined;
    now: number;
    thread: { userId?: string };
    userId: string;
}

export const hasThreadReadAccess = ({ access, now, thread, userId }: ThreadReadAccessInput): boolean => {
    if (thread.userId !== undefined && thread.userId === userId) {
        return true;
    }

    if (!access) {
        return false;
    }

    return access.expiresAt === undefined || access.expiresAt >= now;
};

/** How a `full` read was granted: the owner, a `threadAccess` grant, or the organization share (read only; it exposes the chat, never the owner's signed-in resources). */
export type ThreadAccessVia = "grant" | "organization" | "owner";

/** Access level on a thread, weakest first. The owner is always `admin`. */
export type ThreadPermission = "admin" | "read" | "write";

const PERMISSION_LEVELS: Record<ThreadPermission, number> = { admin: 3, read: 1, write: 2 };

export const meetsThreadPermission = (granted: ThreadPermission, required: ThreadPermission): boolean =>
    PERMISSION_LEVELS[granted] >= PERMISSION_LEVELS[required];

/**
 * - `full` — owner (`admin`), live grantee (the grant's permission) or, read only, an organization member (`via`): the raw row. `expiresAt`: when a
 *   grantee's grant ends, for a live read that must stop showing the thread then (a cached live query is not
 *   re-run when only the clock moves). `revision`: a grantee's grant revision as this read saw it
 *   (`agent/grant-revision.ts`; 0 for a grant from before revisions).
 * - `redacted` — a live PUBLIC thread and anyone else, including no caller at
 *   all: only what `redactThreadForPublicViewer` / `toPublicThreadMessages`
 *   let through. Never an authorization for anything but that projection.
 * - `locked` — the owner, but the thread has a passcode and the caller's proof
 *   is missing, stale or from an earlier epoch. Nothing but the lock state.
 * - `null` — nothing, including a missing thread, and a locked thread or one
 *   being deleted for good for anyone who is not the owner (no grants, no
 *   organization share, no public view).
 */
export type ThreadReadAccess =
    | { expiresAt?: number; kind: "full"; permission: ThreadPermission; revision?: number; thread: Doc<"threads">; via: ThreadAccessVia }
    | { kind: "locked"; thread: Doc<"threads"> }
    | { kind: "redacted"; thread: Doc<"threads"> }
    | null;

/**
 * THE decision of who may read a thread. Every client-reachable read goes
 * through here, so the owner/grant/expiry/public rules exist once. A caller
 * that needs raw rows or authorizes a write accepts `full` only.
 *
 * Deleted threads are left to the caller (the owner's trash still reads them),
 * except that a deleted or temporary thread is never shown `redacted` — the
 * share page (`getPublicThread`) refuses both.
 *
 * `unlockProof` is the caller's passcode proof for a locked thread. A caller
 * that does not pass one (internal jobs, public surfaces) is refused a locked
 * thread, which is the fail-closed default.
 */
export const resolveThreadReadAccess = async (
    context: Pick<QueryContext, "db">,
    threadId: Id<"threads">,
    userId: string | null | undefined,
    unlockProof?: string | null,
    options: { primary?: boolean } = {},
): Promise<ThreadReadAccess> => {
    // The decision reads past row-level security (a grantee cannot see the
    // owner's row until it is admitted); the admission below is what then lets
    // the procedure's own reads of the thread and its rows through.
    const db = systemDb(context);
    const thread = await db.get("threads", threadId);

    if (!thread) {
        return null;
    }

    if (userId && thread.userId === userId) {
        if (isThreadLocked(thread) && !(await isUnlockProofValid(db, thread, userId, unlockProof, Date.now()))) {
            return { kind: "locked", thread };
        }

        admitThread(context, threadId, "admin", userId);

        return { kind: "full", permission: "admin", thread, via: "owner" };
    }

    // A locked thread is owner-only: no grant or public view reads past its passcode.
    if (isThreadLocked(thread)) {
        return null;
    }

    // A chat being deleted for good is nobody's to read but its owner's: its pages go one by one, and a grant or a share given just before
    // the delete began stands until the last of them (`agent/threads.ts`).
    if (thread.deletingAt !== undefined) {
        return null;
    }

    if (userId) {
        // `.global()` (D1): a grant is read from whichever shard the caller is on.
        // `primary`: a caller about to write on the strength of the grant must not see one a replica still holds.
        // A copy a removal or a merge is deleting (its tombstone) grants nothing, also when that delete stopped part way.
        const access = await findLiveGrant(context, threadId, userId, { primary: options.primary === true });
        const grant = access && hasThreadReadAccess({ access, now: Date.now(), thread, userId }) ? access : null;
        const answerFromGrant = (held: NonNullable<typeof grant>): ThreadReadAccess => {
            admitThread(context, threadId, held.permission, userId);

            return {
                ...(held.expiresAt !== undefined && { expiresAt: held.expiresAt }),
                kind: "full",
                permission: held.permission,
                revision: held.revision ?? 0,
                thread,
                via: "grant",
            };
        };

        // A live grant is answered as a grant, whatever the organization share says: its holder keeps what the grant gave them (the live
        // view, human-check cards, tool permissions, the shared-with list) and its revision, and the answer names its end. The share
        // answers only when there is no live grant (or the grant has ended).
        if (grant) {
            return answerFromGrant(grant);
        }

        // The organization share: read only, no grant revision (nothing orders an org read against an unshare), and only on a
        // chat that names a share, so a chat that is not shared costs no extra read.
        if (thread.orgSharedWith !== undefined && (await orgShareAdmitsReader(context, thread, userId, { primary: options.primary === true }))) {
            admitThread(context, threadId, "read", userId);

            // The chat's content, not its owner's configuration: every caller gets the projected row (`org-reader-projection.ts`).
            return { kind: "full", permission: "read", thread: orgReaderThread(thread), via: "organization" };
        }
    }

    if (thread.isPublic === true && thread.deleted !== true && thread.isTemporary !== true) {
        admitThread(context, threadId, "public", userId ?? null);

        return { kind: "redacted", thread };
    }

    return null;
};

/*
 * The `require*` helpers below all fail the same way: `throwThreadNotFound`
 * (NOT_FOUND) for a thread the caller cannot reach as much as for a missing one,
 * so the answer is no oracle for which thread ids exist.
 */

/**
 * The caller must OWN the thread — not a grantee, whatever their permission.
 * For rows hung off a thread that only the owner manages (knowledge links,
 * thread variables, relationships): a grantee writing one would plant it in
 * someone else's thread.
 */
export const requireOwnedThread = async (
    context: Pick<QueryContext, "db">,
    threadId: Id<"threads">,
    userId: string,
    unlockProof?: string | null,
): Promise<Doc<"threads">> => {
    const thread = await context.db.get("threads", threadId);

    if (!thread || thread.userId !== userId) {
        return throwThreadNotFound();
    }

    if (isThreadLocked(thread) && !(await isUnlockProofValid(systemDb(context), thread, userId, unlockProof, Date.now()))) {
        return throwThreadLocked();
    }

    admitThread(context, threadId, "admin", userId);

    return thread;
};

/**
 * The owner's thread row, with NO passcode check. For the operations that
 * must work on a locked thread without its passcode: move to trash, restore,
 * permanent delete, and the lock management itself. Do not use it to read or
 * write content.
 */
export const requireOwnedThreadIgnoringLock = async (context: Pick<QueryContext, "db">, threadId: Id<"threads">, userId: string): Promise<Doc<"threads">> => {
    const thread = await context.db.get("threads", threadId);

    if (!thread || thread.userId !== userId) {
        return throwThreadNotFound();
    }

    admitThread(context, threadId, "admin", userId);

    return thread;
};

/**
 * The caller must hold at least `level` on the thread — the owner (always
 * `admin`) or a live grantee. A public thread's redacted view is not access.
 */
export const requireThreadPermission = async (
    context: Pick<QueryContext, "db">,
    threadId: Id<"threads">,
    userId: string,
    level: ThreadPermission,
    unlockProof?: string | null,
    options: { primary?: boolean } = {},
): Promise<{ permission: ThreadPermission; thread: Doc<"threads">; via: ThreadAccessVia }> => {
    const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof, options);

    if (access?.kind === "locked") {
        return throwThreadLocked();
    }

    if (access?.kind !== "full" || !meetsThreadPermission(access.permission, level)) {
        return throwThreadNotFound();
    }

    return { permission: access.permission, thread: access.thread, via: access.via };
};

/**
 * The action form of {@link requireThreadPermission}: an action reaches the
 * database only through `runQuery`. Same rule, same error.
 */
export const requireThreadPermissionInAction = async (
    context: Pick<ActionContext, "runQuery">,
    threadId: Id<"threads">,
    userId: string,
    level: ThreadPermission,
    /** An action that runs a model on the thread, or spends its owner's quota, refuses an organization reader: the share is to read. */
    options: { refuseOrganization?: boolean } = {},
): Promise<ThreadPermission> => {
    const access = await context.runQuery(internal.agent.threads.checkThreadAccessBatch, { requiredPermission: level, threadId, userId });

    if (!access.hasAccess || (options.refuseOrganization === true && access.via === "organization")) {
        return throwThreadNotFound();
    }

    return access.permission;
};

/**
 * What a PUBLIC thread shows a viewer who is neither owner nor grantee.
 *
 * An allow-list: identity, title, dates and the fields the thread page needs to
 * pick a renderer (`mode`, `model`). No owner id, system prompt, org/team/project
 * ids, tags or summary. `publicAccessToken` stays on purpose: the viewer can
 * already read the thread, and the web app uses it to move them to the
 * read-only `/thread/$token` page.
 */
type RedactedKey = "_creationTime" | "_id" | "mode" | "model" | "publicAccessToken" | "status" | "title" | "updatedAt";

export type RedactedThread<T extends Pick<ThreadLike, "_creationTime" | "_id" | "status">> = Pick<T, Extract<RedactedKey, keyof T>> & { isPublic: true };

interface ThreadLike {
    _creationTime: number;
    _id: string;
    status: string;
}

export const redactThreadForPublicViewer = <T extends Partial<Record<RedactedKey, unknown>> & ThreadLike>(thread: T): RedactedThread<T> => {
    const redacted: Record<string, unknown> = { isPublic: true };

    for (const key of ["_creationTime", "_id", "mode", "model", "publicAccessToken", "status", "title", "updatedAt"] as const) {
        if (thread[key] !== undefined && thread[key] !== null) {
            redacted[key] = thread[key];
        }
    }

    return redacted as RedactedThread<T>;
};

/**
 * Admits a thread the caller was just proven to OWN by an ad-hoc check
 * (`thread.userId !== userId → refuse`), for row-level security. Needed where
 * the procedure then reads the thread's rows: a write grantee's replies carry
 * the grantee's `userId`, and are the owner's to read only through the thread.
 */
export const admitOwnedThread = (context: unknown, thread: { _id: string; userId?: string }, userId: string): void => {
    if (thread.userId === userId) {
        admitThread(context, thread._id, "admin", userId);
    }
};
