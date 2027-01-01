/**
 * `/chat/start` with a `clientMessageId`: a client that resends after an ambiguous failure (a timeout, a dropped
 * connection, a 5xx after the save) gets the first send's answer, never a second prompt or a second thread.
 *
 * The send is a `chat-start` claim keyed `<userId>:<clientMessageId>` (`lib/claim-once.ts`), so one user's id never
 * matches another's. {@link claimChatStart} takes it before the daily charge, with the request's fingerprint
 * ({@link chatStartFingerprint}): the same id on a different send is refused, never answered with the first send's ids.
 * The save checks the claim and records the saved ids on it in the SAME transaction as the thread and the prompt, with no
 * nested mutation (`createThreadWithInitialMessage`, {@link saveStartPrompt}), so a claim either has its ids or saved
 * nothing; a text turn's goal and stream are recorded the same way, in `startGoal` ({@link recordStartGoal}) and
 * `createStreamWithMessage` ({@link recordStartStream}). A
 * later request with the id is answered from the record: a duplicate, with a fresh token for the turn's stream (the
 * reconnect path), or `in_progress` while the first has not finished. After {@link CHAT_START_LEASE_MS} an unfinished
 * send counts as dead: one with nothing saved is taken over from scratch, a text turn saved without a stream is resumed
 * from its saved prompt. Either way the claim gets a new fence, so the dead send's late save, goal or stream finds it
 * moved and refuses.
 *
 * The claim lives on the shard `/chat/start` runs on, the thread owner's: the save must check it in its own
 * transaction, and a transaction never spans two shards. A resend names the same thread (the fingerprint binds it), so
 * it reaches the same claim; one id used for sends into two owners' chats is two sends.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { claimFence, claimRow, recordClaimResult } from "../lib/claim-once";
import { currentUserShard } from "../lib/shard-context";
import { sha256Hex } from "../lib/crypto";
import { getUser } from "../auth/lib/better-auth-queries";
import { isErasing } from "../lib/account-moves";
import { mergedGuestTarget } from "../lib/shard-routes";
import { authQuery } from "../lib/crpc";
import { systemDb } from "../lib/rls/scope";
import { patchRow } from "../lib/patch";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { MAX_LENGTH } from "../lib/validators";
import { onOwnShard } from "../lib/own-shard";
import { endSentDraft } from "../drafts/store";
import { vSentDraft } from "../drafts/validators";
import { withoutSender } from "./lib/held-steer";
import { clearContextRowHandler } from "./lib/clear-context-row";
import { savePromptInTransaction } from "./lib/save-prompt";
import type { SteerEntry } from "./lib/steer-queue";
import { threadGateOutcome } from "./lib/thread-gate";
import type { StartTitleJob } from "./lib/start-title-jobs";
import { startTitleJobs } from "./lib/start-title-jobs";
import { canClaimStreamRun } from "./streaming/persistent/library";

/** The claim's scope. */
export const CHAT_START_SCOPE = "chat-start";

/** A day: covers any client's retries of one send, and the cron purge removes the row after. */
export const CHAT_START_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long the claim of a send that SAVED its prompt lives (from its save, and from a takeover): a client may keep the id of
 * a send whose answer it lost for as long as the app runs, and a resend after the first day must still be answered with the
 * saved ids, never saved again. A send with nothing saved keeps the day above: it holds no message to duplicate.
 */
export const CHAT_START_SAVED_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** How long a send may take from its claim to its save before a retry counts it as dead and takes the claim over. */
export const CHAT_START_LEASE_MS = 2 * 60 * 1000;

/** Bounded, and the charset of a document id: no `:`, so `<userId>:<id>` is never ambiguous. */
const CLIENT_MESSAGE_ID_RE = new RegExp(String.raw`^[\w-]{1,${String(MAX_LENGTH.id)}}$`, "u");

export const isValidClientMessageId = (value: unknown): value is string => typeof value === "string" && CLIENT_MESSAGE_ID_RE.test(value);

/** What makes two requests the same send: where it goes, what it saves, whether it streams or starts a goal, and how it runs. */
export interface ChatStartRequest {
    contentType: "image" | "text" | "video";
    fileIds?: string[];
    goal?: string;
    guestMessageId?: string;
    parentId?: string;
    prompt?: string;
    /**
     * Every other input the request sets (page context, model and generation settings, a goal's round cap, a new chat's
     * own settings), in a fixed key order: a resend that changes one is another send, never answered with the first's ids.
     */
    settings?: unknown;
    /** The existing thread, or none for a new chat. */
    threadId?: string;
}

/**
 * `value` with every nested object's keys sorted, so two requests that differ only in the order a client wrote their
 * keys (`cinemaSettings`, `pageContext`, a goal) digest alike. Arrays keep their order: it can mean something.
 */
const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        return value.map((item: unknown) => canonical(item));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .toSorted(([left], [right]) => left.localeCompare(right, "en"))
                .map(([key, item]) => [key, canonical(item)]),
        );
    }

    return value;
};

/** A digest of {@link ChatStartRequest}, in a fixed field order and with nested keys sorted (`canonical`). */
export const chatStartFingerprint = async (request: ChatStartRequest): Promise<string> =>
    await sha256Hex(
        JSON.stringify(
            canonical([
                request.threadId ?? null,
                request.contentType,
                request.prompt ?? null,
                request.fileIds ?? [],
                request.guestMessageId ?? null,
                request.parentId ?? null,
                request.goal ?? null,
                request.settings ?? null,
            ]),
        ),
    );

const vStartTitleJob = v.union(v.literal("category"), v.literal("title"));

/** The fence the save checks: the claim it took, by its key and `claimedAt`. */
export const vStartClaim = v.object({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.short) });

export type StartClaim = Infer<typeof vStartClaim>;

/** The claim's `result`: the send's fingerprint from the claim on, its ids with the save, then its goal and stream with them (a text turn). */
interface StartRecord {
    fingerprint: string;
    /** The goal the send started: a resumed send runs it, and starts no second one. */
    goalId?: string;
    /** The chat was deleted for good: its ids are gone from this record, and the id answers "not found" so a resend makes nothing again. */
    gone?: boolean;
    messageId?: string;
    /** The model the prompt was saved with: a resend runs on it, whatever the thread's agent resolves to by then. */
    model?: string;
    /** The save created the thread: a resumed send schedules a new chat's title jobs. */
    newThread?: boolean;
    /** The send's goal was refused after its save (`recordStartRefused`): every later request with the id gets the same 400, and nothing resumes it. */
    refused?: { error: string };
    streamId?: string;
    threadId?: string;
    /** The send's title jobs each scheduled by some try, its first, a resume or a resend (`recordStartTitlesScheduled`): no resend schedules them again. */
    titleJobsScheduled?: StartTitleJob[];
}

type SavedRecord = StartRecord & { messageId: string; threadId: string };

const vClaimOutcome = v.union(
    v.object({ claim: vStartClaim, outcome: v.literal("claimed") }),
    v.object({ outcome: v.literal("in_progress") }),
    // The id was used for a different send.
    v.object({ outcome: v.literal("mismatch") }),
    // A saved send's chat refuses the sender's write now (locked without a proof, gone, or in the trash): nothing was taken over.
    v.object({ outcome: v.literal("locked") }),
    v.object({ outcome: v.literal("denied") }),
    // The send's goal was refused after its save: the caller answers with the same 400, and makes no stream or run.
    v.object({ error: v.string(), outcome: v.literal("refused") }),
    v.object({
        messageId: v.string(),
        model: v.optional(v.string()),
        outcome: v.literal("duplicate"),
        streamId: v.optional(v.string()),
        /** The stream has no run yet (its queue submission may have failed): the caller queues it again, which a run claims once. */
        streamUnclaimed: v.optional(v.boolean()),
        threadId: v.string(),
        /**
         * The title jobs no try has recorded scheduled (they follow the run, so a failed queue submission skipped them, or a
         * scheduler submission failed): the caller schedules these only, then records each one it scheduled under `claim`
         * (`recordStartTitlesScheduled`). Until then every resend gets them, whether or not a worker took the run. Both are
         * keyed by the prompt, so a job scheduled twice is charged once (`autoTitleChargeKey`, `createCategoryChat`'s claim).
         */
        titleJobs: v.optional(v.object({ claim: vStartClaim, jobs: v.array(vStartTitleJob) })),
    }),
    // A text turn saved but never queued, and past its lease: the caller makes its stream and run, and saves nothing.
    v.object({
        claim: vStartClaim,
        messageId: v.string(),
        model: v.optional(v.string()),
        newThread: v.optional(v.boolean()),
        outcome: v.literal("resume"),
        threadId: v.string(),
    }),
);

const startKey = (userId: string, clientMessageId: string): string => `${userId}:${clientMessageId}`;

/**
 * The daily charge's key for a keyed send (`chargeDailyLimit`'s `chargeKey`): the user, the id and the request's fingerprint.
 * It outlives the send's claim being given back after a failed save, so a retry of the same send is not charged again; the
 * same id on another request is another send. No day in it: a retry just after midnight is the send the first day paid for.
 */
export const startChargeKey = (userId: string, clientMessageId: string, fingerprint: string): string =>
    `chat-start:${userId}:${clientMessageId}:${fingerprint}`;

const recordOf = (result: string | undefined): StartRecord | undefined => (result === undefined ? undefined : (JSON.parse(result) as StartRecord));

const isSaved = (record: StartRecord | undefined): record is SavedRecord => record?.messageId !== undefined && record.threadId !== undefined;

/**
 * Takes the send, or says why not: `mismatch` when the id was used for a different send, `duplicate` with what the first
 * send recorded, `in_progress` while the first send is within its lease and has not finished (saved, and for a text turn
 * `streams`, given its stream), or `resume` for a text turn whose sender died between its save and its stream.
 */
/**
 * Whether a send under this client id has already saved its prompt (a resend). Read-only: `/chat/start` asks it before it checks a
 * resend's files, which the first send already checked; the send's own claim (`claimChatStart`) still decides the answer.
 */
export const peekChatStart = internalQuery
    .input({ clientMessageId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ saved: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const existing = await claimRow(ctx, CHAT_START_SCOPE, startKey(args.userId, args.clientMessageId));

        return { saved: isSaved(recordOf(existing?.result)) };
    });

/**
 * Where a send whose answer the client never received ended up, for the caller's own `clientMessageId`: the chat its first try
 * saved the prompt into, and whether that chat still takes the caller's write. A client with a returned prompt of a new chat
 * (it never got a thread id) asks this before resending, so the prompt is linked to its chat and a lock or a delete on it is
 * applied to the item first. Read-only; `none` when nothing was saved under the id.
 */
/**
 * `gone`: deleted for good or being deleted; `threadId` is empty once the claim no longer names the chat
 * ({@link tombstoneStartClaimsOfThread}). `trashed`: in the trash, which its owner can undo. `denied`: the caller may not write
 * to it now. `locked`: locked without a proof. `ok`: it takes the caller's write.
 */
type SavedStart = { outcome: "none" } | { outcome: "denied" | "gone" | "locked" | "ok" | "trashed"; threadId: string };

export const savedStartOf = async (ctx: Pick<QueryCtx, "db">, userId: string, clientMessageId: string): Promise<SavedStart> => {
    const existing = await claimRow(ctx, CHAT_START_SCOPE, startKey(userId, clientMessageId));
    const record = recordOf(existing?.result);

    // A text and not a missing field: an app from before this answer drops every item that shares its `threadId`, a missing one's included.
    if (record?.gone === true) {
        return { outcome: "gone", threadId: "" };
    }

    if (!isSaved(record)) {
        return { outcome: "none" };
    }

    // Read past row-level security: a collaborator is not the thread row's reader, and a guarded read would call a shared chat gone.
    const thread = await systemDb(ctx).get("threads", record.threadId as Id<"threads">);

    if (thread === null || thread.deletingAt !== undefined) {
        return { outcome: "gone", threadId: record.threadId };
    }

    if (thread.deleted === true) {
        return { outcome: "trashed", threadId: record.threadId };
    }

    const outcome = await threadGateOutcome(ctx, { level: "write", primary: true, threadId: record.threadId as Id<"threads">, unlockProof: undefined, userId });

    return { outcome, threadId: record.threadId };
};

export const lookupSavedStart = authQuery
    .input({ clientMessageId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.object({ outcome: v.literal("none") }),
            v.object({
                outcome: v.union(v.literal("denied"), v.literal("gone"), v.literal("locked"), v.literal("ok"), v.literal("trashed")),
                threadId: v.string(),
            }),
        ),
    )
    .query(async ({ args: { clientMessageId }, ctx }) => {
        const saved = await savedStartOf(ctx, ctx.user.userId, clientMessageId);

        ctx.log.event("chat.lookup_saved_start", { outcome: saved.outcome });

        return saved;
    });

export const claimChatStart = internalMutation
    .input({
        clientMessageId: v.string().max(MAX_LENGTH.id),
        fingerprint: v.string().max(MAX_LENGTH.short),
        streams: v.boolean(),
        /**
         * Set by a request that named no thread (a new chat's resend): the write gate never saw the chat its first try saved into,
         * so a saved send is answered or taken over only while that chat still takes the sender's write, decided in this same
         * transaction as the takeover.
         */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
        withoutThread: v.optional(v.boolean()),
    })
    .output(vClaimOutcome)
    .mutation(async ({ args: { clientMessageId, fingerprint, streams, unlockProof, userId, withoutThread }, ctx }) => {
        const key = startKey(userId, clientMessageId);
        const existing = await claimRow(ctx, CHAT_START_SCOPE, key);
        const record = recordOf(existing?.result);

        if (existing && record?.fingerprint !== fingerprint) {
            return { outcome: "mismatch" as const };
        }

        if (record?.gone === true) {
            return { outcome: "denied" as const };
        }

        if (record?.refused !== undefined) {
            return { error: record.refused.error, outcome: "refused" as const };
        }

        if (withoutThread === true && isSaved(record)) {
            const thread = await ctx.db.get("threads", record.threadId as Id<"threads">);
            const outcome =
                thread === null || thread.deleted === true || thread.deletingAt !== undefined
                    ? "denied"
                    : await threadGateOutcome(ctx, { level: "write", primary: true, threadId: record.threadId as Id<"threads">, unlockProof, userId });

            if (outcome !== "ok") {
                return { outcome };
            }
        }

        if (isSaved(record) && (!streams || record.streamId !== undefined)) {
            const { messageId, model, newThread, streamId, threadId } = record;
            // A stream row the retention sweep has removed is gone, not unstarted: the reply is read from the thread.
            const streamRow = streamId === undefined ? null : await ctx.db.get("persistentStreams", streamId as Id<"persistentStreams">);
            const liveStreamId = streamRow === null ? undefined : streamId;
            const unclaimed = streamRow !== null && canClaimStreamRun(streamRow);
            // A text turn's title jobs that no try recorded scheduled: whatever became of the run, a try that died or failed to
            // schedule one leaves it to the next resend.
            const scheduled = record.titleJobsScheduled ?? [];
            const pendingTitleJobs = existing !== null && streams ? startTitleJobs("text", newThread === true).filter((job) => !scheduled.includes(job)) : [];

            return {
                messageId,
                ...(model !== undefined && { model }),
                ...(existing !== null &&
                    pendingTitleJobs.length > 0 && { titleJobs: { claim: { claimedAt: existing.claimedAt, key }, jobs: pendingTitleJobs } }),
                outcome: "duplicate" as const,
                ...(liveStreamId !== undefined && { streamId: liveStreamId, ...(unclaimed && { streamUnclaimed: true }) }),
                threadId,
            };
        }

        if (existing && ctx.now - existing.claimedAt < CHAT_START_LEASE_MS) {
            return { outcome: "in_progress" as const };
        }

        if (existing && isSaved(record)) {
            // A new fence: the dead sender's goal or stream, if it ever comes, finds the claim moved and refuses. A new day
            // with it, so a takeover late in the first one still finds its claim when it makes the goal and the stream.
            await patchRow(ctx.db, "idempotencyClaims", existing, {
                claimedAt: ctx.now,
                expiresAt: Math.max(existing.expiresAt, ctx.now + CHAT_START_CLAIM_TTL_MS),
            });

            return {
                claim: { claimedAt: ctx.now, key },
                messageId: record.messageId,
                ...(record.model !== undefined && { model: record.model }),
                ...(record.newThread === true && { newThread: true }),
                outcome: "resume" as const,
                threadId: record.threadId,
            };
        }

        if (existing) {
            // Lapsed with nothing saved: that send died before its save.
            await ctx.db.delete("idempotencyClaims", existing._id);
        }

        const claimedAt = await claimFence(ctx, CHAT_START_SCOPE, key, { ttlMs: CHAT_START_CLAIM_TTL_MS, userId });

        // Unreachable: the key was free or just freed in this transaction.
        if (claimedAt === null) {
            return { outcome: "in_progress" as const };
        }

        await recordClaimResult(ctx, CHAT_START_SCOPE, key, claimedAt, JSON.stringify({ fingerprint } satisfies StartRecord));

        return { claim: { claimedAt, key }, outcome: "claimed" as const };
    });

/** Claims rewritten per call when a chat is deleted: bounded writes, the rest follow in a scheduled call. */
const TOMBSTONE_BATCH = 200;

/**
 * Takes the thread and message ids out of a deleted chat's claims, so they never outlive it, but keeps each claim (its key and
 * request fingerprint) as a "gone" record: a resend of a send whose answer was lost must be told the chat is gone, not make a
 * new chat of the prompt. Returns whether more claims are left than one batch covers.
 */
export const tombstoneStartClaimsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: string): Promise<boolean> => {
    const rows = await ctx.db
        .query("idempotencyClaims")
        .withIndex("by_scope_threadId", (q) => q.eq("scope", CHAT_START_SCOPE).eq("threadId", threadId))
        .take(TOMBSTONE_BATCH);

    await Promise.all(
        rows.map(async (row) => {
            const record = recordOf(row.result);

            await patchRow(ctx.db, "idempotencyClaims", row, {
                result: JSON.stringify({ fingerprint: record?.fingerprint ?? "", gone: true } satisfies StartRecord),
                threadId: undefined,
            });
        }),
    );

    return rows.length === TOMBSTONE_BATCH;
};

/** Whether the sender's account is being erased (its marker is set) or erased (its user row is gone). */
const isSenderErased = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<boolean> =>
    (await isErasing(ctx, userId)) || (await getUser(ctx, userId)) === null;

/**
 * Records that `userId` has rows on `ownerId`'s shard, for the account erasure's sweep: saved send claims, or a message
 * held on one of the owner's replies (`teammate-steering.ts`). Idempotent.
 */
export const ensureStartClaimRoute = async (ctx: Pick<MutationCtx, "db" | "now">, ownerId: string, userId: string): Promise<void> => {
    const route = await ctx.db.startClaimRoutes.findFirst({ consistency: "primary", where: { ownerId, userId } });

    if (route === null) {
        // A guest that is merging into an account is that account's sender: its erasure sweeps the claims, whichever id they carry.
        const accountId = (await mergedGuestTarget(ctx, userId)) ?? userId;

        await ctx.db.insert("startClaimRoutes", { accountId, createdAt: ctx.now, ownerId, userId });
    }
};

/** Claims one erasure call deletes on an owner's shard: bounded writes, the caller repeats while `hasMore`. */
const ERASE_CLAIMS_BATCH = 200;

/**
 * Runs on a chat owner's shard during an account erasure (`gdpr/steps.ts#eraseStartClaimsOnOwnerShards`): deletes a batch of the erased
 * user's claims there, the saved sends they made as a collaborator with their thread and message ids. Every claim tagged with the user
 * goes, whatever its scope, as `deleteUserIntegrations` does on the user's own shard.
 */
export const eraseStartClaimsOfUser = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(ERASE_CLAIMS_BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("idempotencyClaims", row._id)));

        // What they still have waiting on a live reply here. Entries of ended replies hold no text and go with the stream.
        // Every page in this call: the sweep drops the route once no claim is left, and nothing would come back for the rest.
        let cursor: string | undefined;

        do {
            const live = await ctx.db.persistentStreams.findMany({
                cursor,
                limit: ERASE_CLAIMS_BATCH,
                where: { status: { in: ["pending", "streaming"] } },
            });

            for (const stream of live.page) {
                const steers = withoutSender(stream.steers as SteerEntry[] | undefined, userId);

                if (steers) {
                    await patchRow(ctx.db, "persistentStreams", stream, { steers });
                }
            }

            cursor = live.isDone ? undefined : (live.continueCursor ?? undefined);
        } while (cursor !== undefined);

        return { hasMore: rows.length === ERASE_CLAIMS_BATCH };
    });

/**
 * The owner shards that hold the claims of an erased account, each with the id its claims are tagged with (the account's own, or a
 * guest's that merged into it), a page at a time: a route is dropped as it is swept, so each call reads the first.
 */
export const listStartClaimRoutes = internalQuery
    .input({ limit: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.object({ ownerId: v.string(), senderId: v.string() })))
    .query(async ({ args: { limit, userId }, ctx }) => {
        const { page } = await ctx.db.startClaimRoutes.findMany({ consistency: "primary", limit, where: { accountId: userId } });

        return page.map((route) => {
            return { ownerId: route.ownerId, senderId: route.userId };
        });
    });

/** The same routes for the account's data export, every one, a page at a time: nothing is dropped as they are read. */
export const listStartClaimRoutesForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ ownerId: v.string(), senderId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const result = await ctx.db.startClaimRoutes.findMany({
            consistency: "primary",
            cursor: cursor ?? undefined,
            limit: 100,
            where: { accountId: userId },
        });

        return {
            continueCursor: result.continueCursor ?? null,
            isDone: result.isDone,
            page: result.page.map((route) => {
                return { ownerId: route.ownerId, senderId: route.userId };
            }),
        };
    });

/**
 * The collaborators whose saved send claims sit on an erasing chat owner's shard, a page at a time. Their claims are erased there
 * before their route goes (`gdpr/steps.ts#eraseStartClaimsOnOwnerShards`), so a collaborator's own later erasure never loses the
 * way to a claim that outlived the owner: a route is dropped as it is swept, so each call reads the first.
 */
export const listStartClaimRoutesToOwner = internalQuery
    .input({ limit: v.number(), ownerId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.object({ ownerId: v.string(), senderId: v.string() })))
    .query(async ({ args: { limit, ownerId }, ctx }) => {
        const { page } = await ctx.db.startClaimRoutes.findMany({ consistency: "primary", limit, where: { ownerId } });

        return page.map((route) => {
            return { ownerId: route.ownerId, senderId: route.userId };
        });
    });

/** Takes the route to an owner shard away once that shard's claims of the sender are gone. */
export const dropStartClaimRoute = internalMutation
    .input({ ownerId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { ownerId, userId }, ctx }) => {
        const { page } = await ctx.db.startClaimRoutes.findMany({ consistency: "primary", limit: 10, where: { ownerId, userId } });

        await Promise.all(page.map((route) => ctx.db.delete("startClaimRoutes", route._id)));

        return null;
    });

/**
 * Claims one backfill step reads. A legacy collaborator claim costs up to three global statements (the owner's account for a guest, the
 * route read, the route insert), and a Free-plan Worker allows 50 per invocation, so a page stays well under it and the cursor is saved.
 */
const BACKFILL_CLAIMS_PAGE = 15;

/** A backfill marker never expires on its own within the window that matters: a year, as the claims it covers could outlive a day. */
const BACKFILL_MARKER_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** The claim scope of a shard's one-time backfill; its key is the shard's id, its `result` the place it stopped at, or `done`. */
const BACKFILL_SCOPE = "start-claim-routes-backfill";

/**
 * Gives the saved send claims written before routes and the `threadId` link existed what they would have had: the chat link (so a
 * chat's delete reaches them) and, for a collaborator's claim, the route to this owner shard (so the account erasure does). A
 * one-time, budgeted walk of this shard's `chat-start` claims, a page per call from where the last stopped. Those claims live a
 * day, so the walk matters only around the deployment. Returns whether the shard is done.
 */
export const backfillStartClaimRoutesPage = async (ctx: Pick<MutationCtx, "db" | "now">, shardKey: string): Promise<{ isDone: boolean }> => {
    const marker = await claimRow(ctx, BACKFILL_SCOPE, shardKey);

    if (marker?.result === "done") {
        return { isDone: true };
    }

    const claimedAt = marker?.claimedAt ?? (await claimFence(ctx, BACKFILL_SCOPE, shardKey, { ttlMs: BACKFILL_MARKER_TTL_MS }));

    if (claimedAt === null) {
        return { isDone: false };
    }

    const after = marker?.result ?? "";
    const rows = await ctx.db
        .query("idempotencyClaims")
        .withIndex("by_scope_key", (q) => q.eq("scope", CHAT_START_SCOPE).gt("key", after))
        .take(BACKFILL_CLAIMS_PAGE);

    for (const row of rows) {
        const record = recordOf(row.result);

        if (row.threadId !== undefined || !isSaved(record)) {
            continue;
        }

        // An account erased (or being erased) before the walk reached its claim must not get a route again: the claim goes with it.

        if (row.userId !== undefined && (await isSenderErased(ctx, row.userId))) {
            await ctx.db.delete("idempotencyClaims", row._id);

            continue;
        }

        const thread = await ctx.db.get("threads", record.threadId as Id<"threads">);

        await patchRow(ctx.db, "idempotencyClaims", row, { threadId: record.threadId });

        if (thread?.userId !== undefined && row.userId !== undefined && thread.userId !== row.userId) {
            await ensureStartClaimRoute(ctx, thread.userId, row.userId);
        }
    }

    const isDone = rows.length < BACKFILL_CLAIMS_PAGE;

    await recordClaimResult(ctx, BACKFILL_SCOPE, shardKey, claimedAt, isDone ? "done" : (rows.at(-1)?.key ?? after));

    return { isDone };
};

/** The shard housekeeping's step of the backfill above (`lib/shard-housekeeping.ts`): a no-op once the shard is done. */
export const sweepStartClaimRoutes = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const shardKey = currentUserShard();

        if (shardKey !== undefined) {
            await backfillStartClaimRoutesPage(ctx, shardKey);
        }

        return null;
    });

/** The rest of a deleted chat's claims, one batch per call, until none is left. */
export const tombstoneStartClaims = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { threadId }, ctx }) => {
        if (await tombstoneStartClaimsOfThread(ctx, threadId)) {
            // Retried without a cap, as the thread purge's own chain is: once the thread row is gone nothing else would find what is left.
            await runAfterWithRetry(ctx.scheduler, 0, internal.chat.start_claim.tombstoneStartClaims, { threadId }, CLEANUP_RETRY);
        }

        return null;
    });

/** After a try scheduled some of a send's title jobs (its first, a resume or a resend): no resend schedules those again. Throws when the claim moved. */
export const recordStartTitlesScheduled = internalMutation
    .input({ claim: vStartClaim, jobs: v.array(vStartTitleJob), messageId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { claim, jobs, messageId }, ctx }) => {
        const { existing, record } = await heldClaim(ctx, claim);

        if (record.messageId !== messageId) {
            throw new LunoraError("CONFLICT", "This message was already sent.");
        }

        const titleJobsScheduled = [...new Set([...(record.titleJobsScheduled ?? []), ...jobs])].toSorted((left, right) => left.localeCompare(right, "en"));

        await patchRow(ctx.db, "idempotencyClaims", existing, { result: JSON.stringify({ ...record, titleJobsScheduled } satisfies StartRecord) });

        return null;
    });

/**
 * Gives the send back when it failed before its save. A claim with saved ids is kept: that send happened. Answers whether
 * it was given back: `false` means the claim is saved or gone, or a retry holds it now.
 */
export const releaseChatStart = internalMutation
    .input({ claim: vStartClaim })
    .output(v.boolean())
    .mutation(async ({ args: { claim }, ctx }) => {
        const existing = await claimRow(ctx, CHAT_START_SCOPE, claim.key);

        // A "gone" record is the deletion's tombstone, not a claim to give back: a late refusal must not undo it.
        if (existing?.claimedAt === claim.claimedAt && !isSaved(recordOf(existing.result)) && recordOf(existing.result)?.gone !== true) {
            await ctx.db.delete("idempotencyClaims", existing._id);

            return true;
        }

        return false;
    });

/** The claim row and its record while `claim` still holds it, or a refusal: a retry took the send over (this one was presumed dead). */
const heldClaim = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim) => {
    const existing = await claimRow(ctx, CHAT_START_SCOPE, claim.key);
    const record = recordOf(existing?.result);

    // A "gone" record (its chat was deleted) holds nothing: no late save, goal or stream may write under it.
    if (!existing || !record || record.gone === true || existing.claimedAt !== claim.claimedAt) {
        throw new LunoraError("CONFLICT", "This message was already sent.");
    }

    return { existing, record };
};

/** For the save's own transaction, before it writes: the claim must still be this send's with nothing saved under it. */
export const assertStartClaimHeld = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim): Promise<void> => {
    const { record } = await heldClaim(ctx, claim);

    if (isSaved(record)) {
        throw new LunoraError("CONFLICT", "This message was already sent.");
    }
};

/** In the save's transaction, after it wrote: what a resend of this send answers with. */
export const recordStartSaved = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    claim: StartClaim,
    saved: { messageId: string; model: string; newThread?: boolean; threadId: string },
): Promise<void> => {
    const { existing, record } = await heldClaim(ctx, claim);

    // The marker is read from a global table and the writes below go to this shard and another table: the platform has no fence across them,
    // so a send whose read precedes an erasure can commit after its second sweep (anolilab/lunora#1883, `docs/agents/lunora-upstream.md`).
    // An account being erased saves nothing new: the erasure's sweep of its claims has read their routes already, or is about to, and a
    // route or claim written after it would outlive the account. The same marker the pin writes check in their own transaction.
    // A finished erasure has no marker left, so the account's absence says it: its user row is gone.
    // The account the claim will belong to, when the sender is a guest merging into one, is checked too: its erasure sweeps the route.
    const owningAccount = existing.userId === undefined ? undefined : ((await mergedGuestTarget(ctx, existing.userId)) ?? existing.userId);

    if (
        existing.userId !== undefined &&
        ((await isSenderErased(ctx, existing.userId)) || (owningAccount !== existing.userId && (await isSenderErased(ctx, owningAccount!))))
    ) {
        throw new LunoraError("CONFLICT", "This account is erased or being erased, so nothing is saved for it.");
    }

    // A collaborator's claim sits on the owner's shard, out of reach of their own account erasure: the route recorded here is how the
    // erasure finds it (`eraseStartClaimsOfUser`). The owner's own claims are erased with their shard.
    // Read past row-level security, as the lookup is: a collaborator's guarded read of a shared chat would find nothing.
    const thread = await systemDb(ctx).get("threads", saved.threadId as Id<"threads">);

    // A chat deleted, being deleted or in the trash, or gone, takes no record: a send landing after the delete would leave its ids for a
    // year. The send is refused as a resend of a tombstoned claim is (`gone`).
    if (thread === null || thread.deleted === true || thread.deletingAt !== undefined) {
        throw new LunoraError("NOT_FOUND", "Thread not found");
    }

    if (thread.userId !== undefined && existing.userId !== undefined && thread.userId !== existing.userId) {
        await ensureStartClaimRoute(ctx, thread.userId, existing.userId);
    }

    await patchRow(ctx.db, "idempotencyClaims", existing, {
        expiresAt: Math.max(existing.expiresAt, ctx.now + CHAT_START_SAVED_TTL_MS),
        result: JSON.stringify({ ...record, ...saved } satisfies StartRecord),
        // Indexed by chat, so deleting the chat for good takes its saved ids with it (`purgeClaimsOfThread`).
        threadId: saved.threadId,
    });
};

/**
 * Before anything a text turn writes after its save (its goal, its stream): the claim must still be this send's, saved
 * and with no stream yet. A sender whose claim was taken over writes nothing, so it cannot supersede the retry's goal.
 */
export const assertStartStreamable = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim) => {
    const held = await heldClaim(ctx, claim);

    if (!isSaved(held.record) || held.record.streamId !== undefined || held.record.refused !== undefined) {
        throw new LunoraError("CONFLICT", "This message was already sent.");
    }

    return held;
};

/**
 * In `startGoal`'s transaction, when it refuses a saved send's goal: the refusal is the send's answer. A later request with
 * the id gets the same 400 (`claimChatStart`), and the saved prompt is never resumed into a run.
 */
export const recordStartRefused = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim, error: string): Promise<void> => {
    const { existing, record } = await assertStartStreamable(ctx, claim);

    await patchRow(ctx.db, "idempotencyClaims", existing, { result: JSON.stringify({ ...record, refused: { error } } satisfies StartRecord) });
};

/**
 * In `startGoal`'s transaction, before it starts one: the goal a takeover of this send already started, if any. A
 * resumed send runs that goal; superseding it with a copy would end the goal its prompt opened.
 */
export const startedGoalOf = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim): Promise<Id<"threadGoals"> | undefined> => {
    const { record } = await assertStartStreamable(ctx, claim);

    return record.goalId as Id<"threadGoals"> | undefined;
};

/** In `startGoal`'s transaction, after its insert: the goal is recorded on the claim, so a resumed send reuses it. */
export const recordStartGoal = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim, goalId: string): Promise<void> => {
    const { existing, record } = await assertStartStreamable(ctx, claim);

    await patchRow(ctx.db, "idempotencyClaims", existing, { result: JSON.stringify({ ...record, goalId } satisfies StartRecord) });
};

/**
 * In `createStreamWithMessage`'s transaction: the claim must still be this send's, saved and with no stream yet, and the
 * stream is recorded on it, so a resend attaches to this run and a takeover never makes a second one.
 */
export const recordStartStream = async (ctx: Pick<MutationCtx, "db">, claim: StartClaim, streamId: string): Promise<void> => {
    const { existing, record } = await assertStartStreamable(ctx, claim);

    await patchRow(ctx.db, "idempotencyClaims", existing, { result: JSON.stringify({ ...record, streamId } satisfies StartRecord) });
};

/**
 * The prompt of a send into an existing thread, saved under its claim in one transaction. `/chat/start` without a
 * `clientMessageId` saves from the HTTP action as before, except a fresh send (`clearContext`), with or without one:
 * its context reset has to commit with the prompt or not at all.
 */
export const saveStartPrompt = internalMutation
    .input({
        claim: v.optional(vStartClaim),
        /** Clear the thread's context before the save, as `/clear` does: a refused or failed save rolls the reset back. */
        clearContext: v.optional(v.object({ clientId: v.string().max(MAX_LENGTH.short), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })),
        fileIds: v.optional(v.array(v.string().max(MAX_LENGTH.id))),
        /** The person whose terms masked `messageContent` in a shared thread (the action masks it before the save). */
        maskOwner: v.optional(v.string().max(MAX_LENGTH.id)),
        messageContent: v.array(v.record(v.string(), v.any())),
        model: v.string().max(MAX_LENGTH.short),
        parentId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The draft the message was written from (`drafts/store.ts#endSentDraft`): ended with the save, or not at all. */
        sentDraft: v.optional(vSentDraft),
        threadId: v.string().max(MAX_LENGTH.id),
        /** The signed-in sender, from the HTTP action's session: in a shared chat, not the thread's owner. */
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ messageId: v.string() }))
    .mutation(async ({ args: { claim, clearContext, fileIds, maskOwner, messageContent, model, parentId, sentDraft, threadId, userId }, ctx }) => {
        if (claim !== undefined) {
            await assertStartClaimHeld(ctx, claim);
        }

        if (clearContext !== undefined) {
            await clearContextRowHandler(ctx, { ...clearContext, threadId: threadId as Id<"threads">, userId });
        }

        const messageId = await savePromptInTransaction(ctx, {
            // Wire boundary: `messageContent` is declared as untyped records, the AI SDK content parts the validator cannot express.
            content: messageContent as unknown as Parameters<typeof savePromptInTransaction>[1]["content"],
            ...(fileIds && fileIds.length > 0 && { fileIds }),
            fromUser: true,
            ...(maskOwner !== undefined && { maskOwner }),
            model,
            ...(parentId !== undefined && { parentId }),
            threadId,
            userId,
        });

        if (claim !== undefined) {
            await recordStartSaved(ctx, claim, { messageId, model, threadId });
        }

        // The sender's drafts are on their own shard: in a chat shared with them this is the owner's, which holds none of them.
        if (sentDraft !== undefined && onOwnShard(userId)) {
            await endSentDraft(ctx, userId, threadId, sentDraft);
        }

        return { messageId };
    });
