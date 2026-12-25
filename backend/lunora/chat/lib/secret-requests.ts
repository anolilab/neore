/**
 * Values the agent asked the user for (`requestSecret`, `chat/tools/request-secret.ts`):
 * the plain functions over `ctx.db` that store one behind an opaque reference and
 * take it back out exactly once.
 *
 * The plaintext is encrypted the way BYOK provider keys are (`lib/encryption.ts`,
 * `provider-keys`) before it is written, and it leaves the row only inside
 * {@link takeRequestedSecret}, which also marks the row `used` and drops the
 * ciphertext in the same write. A reference is bound to the user AND the thread
 * that asked, so a copy of it in a fork or a share view is worthless.
 */
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { decryptKey, encryptKey } from "../../lib/encryption";
import { patchRow } from "../../lib/patch";
import { APPROVAL_ABANDONED_BY, isOwnersRequest } from "./tool-approval-claim";
import { signInTargetOf } from "./connector-sign-in-pause";
import type { SecretFailure, SecretUse } from "../tools/request-secret-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import {
    isForbiddenSecretHeader,
    SECRET_HEADER_NAME_MAX,
    SECRET_HEADER_NAME_RE,
    SECRET_HEADER_VALUE_MAX,
    SECRET_PROVIDER_KEY_MAX,
    SECRET_PROVIDERS,
    SECRET_TTL_MS,
} from "../tools/request-secret-constants";

type Database = Pick<MutationCtx, "db">;

const REF_PREFIX = "sec_";

/** An unguessable, URL-safe reference. */
export const newSecretRef = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(24));

    return `${REF_PREFIX}${btoa(String.fromCodePoint(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "")}`;
};

export const secretExpiresAt = (now: number): number => now + SECRET_TTL_MS;

export const isSecretExpired = (row: { expiresAt: number }, now: number): boolean => row.expiresAt <= now;

/** The longest value the destination takes, as a manual save would cap it. */
export const secretValueMax = (use: SecretUse): number => (use.kind === "provider_key" ? SECRET_PROVIDER_KEY_MAX : SECRET_HEADER_VALUE_MAX);

/** A reason a request names a destination that does not exist, or `undefined` when it is acceptable. */
export const invalidSecretUse = (use: SecretUse): string | undefined => {
    if (use.kind === "provider_key") {
        return (SECRET_PROVIDERS as ReadonlyArray<string>).includes(use.provider) ? undefined : `Unknown provider "${use.provider}"`;
    }

    if (use.server.trim().length === 0) {
        return "Name the MCP server";
    }

    if (use.header.length === 0 || use.header.length > SECRET_HEADER_NAME_MAX || !SECRET_HEADER_NAME_RE.test(use.header)) {
        return "Not a valid header name";
    }

    return isForbiddenSecretHeader(use.header) ? `A secret cannot be sent as the ${use.header} header` : undefined;
};

/** Store `value` for `row.userId`'s thread and return the reference that stands for it. The caller stamps `userId` from the claimed run, never from a client. */
export const storeRequestedSecret = async (
    ctx: Database,
    row: {
        approvalId: string;
        label: string;
        now: number;
        /** The reply that asked; its end drops the value ({@link discardThreadSecrets}). */
        replyKey?: string;
        threadId: Id<"threads">;
        use: SecretUse;
        userId: string;
        value: string;
    },
): Promise<string> => {
    const ref = newSecretRef();

    await ctx.db.insert("requestedSecrets", {
        approvalId: row.approvalId,
        createdAt: row.now,
        encryptedValue: await encryptKey(row.value, "provider-keys"),
        expiresAt: secretExpiresAt(row.now),
        label: row.label,
        ref,
        ...(row.replyKey !== undefined && { replyKey: row.replyKey }),
        status: "saved",
        threadId: row.threadId,
        use: row.use,
        userId: row.userId,
    });

    return ref;
};

export type TakenSecret = { ok: false; status: SecretFailure } | { ok: true; use: SecretUse; value: string };

/** Says whether the destination the user approved exists; the reference is left unused when it does not. */
type DestinationCheck = (use: SecretUse) => boolean;

/**
 * Take the value behind `ref` for a consumer of `kind`. It works once: the row
 * becomes `used` and its ciphertext is removed in the same write, so a second
 * call (or a redelivered tool call) finds nothing to read. A throw by the caller
 * afterwards rolls the whole mutation back, restoring the value.
 */
export const takeRequestedSecret = async (
    ctx: Database,
    args: { kind: SecretUse["kind"]; now: number; ref: string; startedBy: string; threadId: string; userId: string },
    destinationExists: DestinationCheck = () => true,
): Promise<TakenSecret> => {
    const row = await ctx.db
        .query("requestedSecrets")
        .withIndex("by_ref", (q) => q.eq("ref", args.ref))
        .first();

    // One answer for a missing ref and for someone else's, so a ref's existence is not revealed.
    if (!row || row.userId !== args.userId || row.threadId !== args.threadId) {
        return { ok: false, status: "not_found" };
    }

    // The spending turn must be one the owner started: a continuation runs as the owner whoever started the turn it resumes.
    if (args.startedBy !== row.userId) {
        return { ok: false, status: "wrong_run" };
    }

    if (isSecretExpired(row, args.now)) {
        if (row.encryptedValue !== undefined) {
            await patchRow(ctx.db, "requestedSecrets", row, { encryptedValue: undefined });
        }

        return { ok: false, status: "expired" };
    }

    if (row.status === "abandoned") {
        return { ok: false, status: "abandoned" };
    }

    if (row.status === "used" || row.encryptedValue === undefined) {
        return { ok: false, status: "used" };
    }

    if (row.use.kind !== args.kind) {
        return { ok: false, status: "wrong_use" };
    }

    if (!destinationExists(row.use)) {
        return { ok: false, status: "destination_missing" };
    }

    let value: string;

    try {
        value = await decryptKey(row.encryptedValue, "provider-keys");
    } catch {
        await patchRow(ctx.db, "requestedSecrets", row, { encryptedValue: undefined, status: "used" });

        return { ok: false, status: "unreadable" };
    }

    await patchRow(ctx.db, "requestedSecrets", row, { encryptedValue: undefined, status: "used" });

    return { ok: true, use: row.use, value };
};

/**
 * The reply a stream belongs to: the key its approval snapshot carries when the stream is a continuation, or the
 * stream's own id when it is the reply's first run (whose snapshot is stamped with that id).
 */
export const replyKeyOfStream = async (ctx: Database, args: { streamId: string; threadId: Id<"threads"> }): Promise<string> => {
    const run = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_streamId", (q) => q.eq("threadId", args.threadId).eq("streamId", args.streamId))
        .first();

    return run?.config.replyKey ?? args.streamId;
};

/** Stream ids per approval lookup of {@link replyKeysOfStreams}. */
const REPLY_KEY_BATCH = 50;

/**
 * The reply keys of several streams, resolved as {@link replyKeyOfStream} does but with one thread-scoped query per
 * {@link REPLY_KEY_BATCH} stream ids, not one per stream. Every id is in the result: a stream with no snapshot is its own key.
 */
const replyKeysOfStreams = async (ctx: Database, args: { streamIds: ReadonlyArray<string>; threadId: Id<"threads"> }): Promise<Map<string, string>> => {
    const keys = new Map(args.streamIds.map((streamId) => [streamId, streamId]));

    for (let start = 0; start < args.streamIds.length; start += REPLY_KEY_BATCH) {
        const page = await ctx.db.toolApprovalRuns.findMany({
            where: { streamId: { in: args.streamIds.slice(start, start + REPLY_KEY_BATCH) }, threadId: args.threadId },
        });

        for (const run of page.page) {
            if (run.streamId !== undefined && run.config.replyKey !== undefined) {
                keys.set(run.streamId, run.config.replyKey);
            }
        }
    }

    return keys;
};

/**
 * The pending requests of one reply: through the `replyKey` index, so another reply's are never read. A row written before
 * the field existed (`backfill-approval-reply-key`) has none: those pending rows are read through the same index and
 * matched on `config.replyKey ?? streamId`. Remove that second read, and the match, once the backfill has run everywhere.
 */
const pendingOfReply = async (ctx: Database, args: { replyKey: string; threadId: Id<"threads"> }) => {
    const keyed = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_status_replyKey", (q) => q.eq("threadId", args.threadId).eq("status", "pending").eq("replyKey", args.replyKey))
        .collect();
    const unkeyed = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_status_replyKey", (q) => q.eq("threadId", args.threadId).eq("status", "pending").eq("replyKey", null))
        .collect();

    return [...keyed, ...unkeyed.filter((run) => (run.config.replyKey ?? run.streamId) === args.replyKey)];
};

/**
 * Drop the ciphertext of the references of one reply (`replyKey`) that are still saved on `threadId`, keeping the rows
 * (a later spend reads `used`). Called when that reply ends for good — finished, failed or stopped, never at a pause —
 * so a value does not wait out its 24 hours once the reply that received it is over, and another reply on the thread
 * keeps its own. `abandon` marks them `abandoned` (a stop that left no run to spend them) instead of leaving `saved`,
 * which a later spend would read as `used`. Returns how many it dropped.
 *
 * What remains: the row itself (status, label, destination, ref, approvalId, expiresAt) until the sweep; and the
 * ciphertext of a reply that never reached an end — a worker killed mid-continuation, or a stream the timeout reaper
 * closed, which does not call this — until its `expiresAt` passes and the housekeeping sweep (every 10 minutes on a
 * shard that was active, else daily for 30 days) deletes the row. A decline stores nothing at all.
 */
export const discardThreadSecrets = async (ctx: Database, args: { abandon?: boolean; replyKey: string; threadId: Id<"threads"> }): Promise<number> => {
    const rows = await ctx.db
        .query("requestedSecrets")
        .withIndex("by_threadId", (q) => q.eq("threadId", args.threadId))
        .collect();
    const live = rows.filter((row) => row.encryptedValue !== undefined && row.replyKey === args.replyKey);

    for (const row of live) {
        await patchRow(ctx.db, "requestedSecrets", row, { encryptedValue: undefined, ...(args.abandon && { status: "abandoned" as const }) });
    }

    return live.length;
};

/** Rows per page of the walk that classifies a pause's requests, and how many pages it reads at most. */
const SECRET_SCAN_PAGE = 50;
const SECRET_SCAN_MAX_PAGES = 4;

/**
 * Which of `wanted` (approval ids of requests whose snapshot predates `secretRequest`) are `requestSecret` calls. Read
 * from the saved messages, newest first and in pages, until every wanted id has been seen as a request or
 * {@link SECRET_SCAN_MAX_PAGES} pages are read; a legacy pause older than that is left as it was (still answerable).
 */
const secretApprovalIdsOf = async (ctx: Database, threadId: Id<"threads">, wanted: ReadonlySet<string>): Promise<Set<string>> => {
    const ids = new Set<string>();

    if (wanted.size === 0) {
        return ids;
    }

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;

    do {
        pages += 1;

        const page = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .order("desc")
            .paginate({ cursor, numItems: SECRET_SCAN_PAGE });

        for (const message of page.page) {
            const content = (message.message as { content?: unknown } | undefined)?.content;
            const parts = Array.isArray(content) ? (content as { approvalId?: string; toolCallId?: string; toolName?: string; type?: string }[]) : [];
            const secretCalls = new Set(
                parts.filter((part) => part.type === "tool-call" && part.toolName === REQUEST_SECRET_TOOL_NAME).map((part) => part.toolCallId),
            );

            for (const part of parts) {
                if (!(part.type === "tool-approval-request" && part.approvalId !== undefined && wanted.has(part.approvalId))) {
                    continue;
                }

                seen.add(part.approvalId);

                if (secretCalls.has(part.toolCallId)) {
                    ids.add(part.approvalId);
                }
            }
        }

        cursor = page.isDone || seen.size >= wanted.size || pages >= SECRET_SCAN_MAX_PAGES ? null : page.continueCursor;
    } while (cursor !== null);

    return ids;
};

/**
 * A reply paused on a request (a consumer tool set to `ask` holds its saved references through the pause) that the person
 * walks away from: Stop with nothing live, or a new message that moves the conversation past it. Drops the ciphertext of
 * every reply with a pending snapshot on `threadId`, in one pass over the thread's saved references. Those requests are
 * denied (`resolvedBy` {@link APPROVAL_ABANDONED_BY}), so none can be answered any more, and a late spend of a reference
 * reads `abandoned`.
 *
 * A pause with several requests shares one reply key, so answering one starts a continuation while another stays
 * pending: a key whose reply has a live stream is skipped, the live run still needs its references. `messageId` narrows
 * it to the reply of that prompt (a Stop that names one); when no stream of the thread carries it, every paused reply goes.
 * `replyKey` narrows it to that one reply (a Stop that names a run), and wins over `messageId`: a prompt can have several replies.
 * `protectedOwner` leaves the requests of turns that person (the thread's owner) started alone: the caller is someone else.
 * `keep` names reply keys whose references stay (a stop has just ended a claimed run that drops its own); their
 * requests are still denied.
 */
export const discardPausedThreadSecrets = async (
    ctx: Database,
    args: { keep?: ReadonlySet<string>; messageId?: string; protectedOwner?: string; replyKey?: string; threadId: Id<"threads"> },
): Promise<number> => {
    const { protectedOwner } = args;

    // Only pending snapshots are read, never the thread's resolved history. A stop that names a reply reads that reply's only.
    const read =
        args.replyKey === undefined
            ? await ctx.db
                  .query("toolApprovalRuns")
                  .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", args.threadId).eq("status", "pending"))
                  .collect()
            : await pendingOfReply(ctx, { replyKey: args.replyKey, threadId: args.threadId });
    // `protectedOwner`: another person's stop or send leaves the requests of the owner's own turns as they are.
    const pending = protectedOwner === undefined ? read : read.filter((run) => !isOwnersRequest(run, protectedOwner));

    if (pending.length === 0) {
        return 0;
    }

    const keys = new Set(pending.map((run) => run.config.replyKey ?? run.streamId).filter((key): key is string => key !== undefined));

    // One reply, by its key: several replies (regenerations) can share a prompt id, so a stop of one never reaches a sibling's.
    // Narrowed before anything else is read for the other replies.
    if (args.replyKey !== undefined) {
        for (const key of keys) {
            if (key !== args.replyKey) {
                keys.delete(key);
            }
        }
    }

    if (keys.size === 0) {
        return 0;
    }

    let cursor: string | undefined;

    do {
        const page = await ctx.db.persistentStreams.findMany({
            cursor,
            limit: 50,
            where: { status: { in: ["pending", "streaming"] }, threadId: args.threadId },
        });

        const liveKeys = await replyKeysOfStreams(ctx, { streamIds: page.page.map((stream) => stream._id), threadId: args.threadId });

        for (const key of liveKeys.values()) {
            keys.delete(key);
        }

        // Every candidate reply has a live run: nothing is left to discard, so no further page needs its keys looked up.
        if (keys.size === 0) {
            return 0;
        }

        cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
    } while (cursor);

    if (args.replyKey === undefined && args.messageId !== undefined) {
        const own = new Set<string>();
        let namedCursor: string | undefined;

        // The prompt's streams in pages, each page's keys in one lookup: a regenerated prompt has many.
        do {
            const named = await ctx.db.persistentStreams.findMany({
                cursor: namedCursor,
                limit: 50,
                where: { messageId: args.messageId, threadId: args.threadId },
            });

            const namedKeys = await replyKeysOfStreams(ctx, { streamIds: named.page.map((stream) => stream._id), threadId: args.threadId });

            for (const key of namedKeys.values()) {
                own.add(key);
            }

            namedCursor = named.isDone ? undefined : (named.continueCursor ?? undefined);
        } while (namedCursor);

        if (own.size > 0) {
            for (const key of keys) {
                if (!own.has(key)) {
                    keys.delete(key);
                }
            }
        }
    }

    if (keys.size === 0) {
        return 0;
    }

    // The secret requests of the reply are denied with it: nothing is waiting on them, and a late answer must not resume it.
    // Any other pending approval stays as it was, answerable.
    const abandoned = pending.filter((run) => keys.has(run.config.replyKey ?? run.streamId ?? ""));
    // Only a snapshot from before `secretRequest` needs the messages to tell; a new plain approval never reads them.
    const legacy = await secretApprovalIdsOf(
        ctx,
        args.threadId,
        new Set(abandoned.filter((run) => run.secretRequest === undefined).map((run) => run.approvalId)),
    );

    for (const run of abandoned) {
        // A sign-in request goes with the reply too: nothing waits on it, and a late answer must not resume the reply.
        if (run.secretRequest === true || signInTargetOf(run) !== undefined || legacy.has(run.approvalId)) {
            await patchRow(ctx.db, "toolApprovalRuns", run, { resolvedAt: Date.now(), resolvedBy: APPROVAL_ABANDONED_BY, status: "denied" });
        }
    }

    // A run the stop is still settling drops its own references when it ends.
    const settling = args.keep ?? new Set<string>();

    for (const key of settling) {
        keys.delete(key);
    }

    const rows = await ctx.db
        .query("requestedSecrets")
        .withIndex("by_threadId", (q) => q.eq("threadId", args.threadId))
        .collect();
    const held = rows.filter((row) => row.encryptedValue !== undefined && row.replyKey !== undefined && keys.has(row.replyKey));

    for (const row of held) {
        await patchRow(ctx.db, "requestedSecrets", row, { encryptedValue: undefined, status: "abandoned" });
    }

    return held.length;
};

/** Delete every row of `threadId`, ciphertext included — the thread is gone, and so is whatever a reply of it was holding. Returns how many. */
export const deleteThreadSecrets = async (ctx: Database, args: { threadId: Id<"threads"> }): Promise<number> => {
    const rows = await ctx.db
        .query("requestedSecrets")
        .withIndex("by_threadId", (q) => q.eq("threadId", args.threadId))
        .collect();

    for (const row of rows) {
        await ctx.db.delete("requestedSecrets", row._id);
    }

    return rows.length;
};

/** Delete the rows on this shard whose reference lapsed, whatever their status. Returns how many. */
export const sweepExpiredSecrets = async (ctx: Database, now: number, limit: number): Promise<number> => {
    const rows = await ctx.db
        .query("requestedSecrets")
        .withIndex("by_expiresAt", (q) => q.lte("expiresAt", now))
        .take(limit);

    for (const row of rows) {
        await ctx.db.delete("requestedSecrets", row._id);
    }

    return rows.length;
};
