/**
 * Messenger connection CRUD functions.
 *
 * Exposed via cRPC for the frontend settings page. Handles creating,
 * listing, updating, and deleting messenger platform connections.
 */
import { LunoraError } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { CONTEXT_CLEAR_CONFLICT, isContextResetRow } from "../agent/context-reset-shape";
import { changeMessageFiles } from "../agent/files";
import { DEFAULT_RECENT_MESSAGES } from "../agent/shared";
import { clearContextRowHandler } from "../chat/lib/clear-context-row";
import { messengerTextPart } from "../chat/lib/attached-text";
import { maskRowsOnThisShard } from "../chat/sensitive-terms-store";
import { insertMessageRow, insertThread, patchMessage, patchThread } from "../agent/table-writes";
import {
    AI_DISCLOSURE_CLAIM_TTL_MS,
    claimedAtOf,
    claimOnce,
    hasClaim,
    MESSENGER_CLAIM_TTL_MS,
    MESSENGER_RUN_SCOPE,
    MESSENGER_RUN_TTL_MS,
    MESSENGER_STOP_SCOPE,
} from "../lib/claim-once";
import { requireLiveSignIn } from "../auth/lib/live-sign-in";
import { readUserRunPlan } from "../auth/lib/plan";
import { timingSafeEqual } from "../lib/crypto";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { getUserTier } from "../lib/rate-limiter";
import { chargeRound, loadTaskAccount, taskAccessProblem } from "../tasks/account";
import { patchRow, withoutUndefined } from "../lib/patch";
import type { MessengerResetOutcome, MessengerStopOutcome } from "./lib/chat-commands";
import { newCommandReply, stopCommandReply, vMessengerResetOutcome, vMessengerStopOutcome } from "./lib/chat-commands";
import type { RetryPolicy } from "../lib/shard-scheduler";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { generatePairingCode, hashPairingCode, PAIRING_CODE_TTL_MS } from "./lib/pairing";
import { deleteShardRoute, setShardRoute } from "../lib/shard-routes";
import { ownedStorageKeys } from "../lib/storage-ownership";
import { isStorageRef, STORAGE_REF_PREFIX } from "../lib/storage-ref";
import { MESSENGER_MAX_OUTBOUND_FILES } from "./lib/media";
import { MESSENGER_REPLY_TOOL_GROUPS, normalizeReplyToolGroups } from "./lib/reply-tools";
import { MAX_LENGTH } from "../lib/validators";
import { clearDeliveryBatch, isClearingChainAlive, recordDeletedConnectionClearing, startDeliveryClearing } from "./delivery-clearing";
import { isDeliverable } from "./delivery-target";
import { isThreadLocked, THREAD_LOCKED_CODE } from "../lib/thread-lock";

const messengerPlatformSchema = v.union(
    v.literal("telegram"),
    v.literal("slack"),
    v.literal("discord"),
    v.literal("whatsapp"),
    v.literal("line"),
    v.literal("feishu"),
    v.literal("teams"),
    v.literal("wechat"),
);
const connectionStatusSchema = v.union(v.literal("active"), v.literal("paused"), v.literal("disconnected"));

// ============================================================================
// cRPC-exposed queries/mutations (authenticated)
// ============================================================================

/**
 * List all messenger connections for the current user.
 *
 * Native `v.*` validators, not `v.from(zod)`: codegen cannot infer through the
 * zod wrapper, so the generated reference was `unknown` and every field read on
 * the frontend failed. The optional columns are declared as `T | null` — not
 * `T | undefined` — because the handler deliberately coerces absent values with
 * `?? null` so the wire shape has a stable key set.
 *
 * `metadata` is `v.any()` (inferring `unknown`, not `any`) because the column
 * itself is `v.any()` in the schema. Nothing writes anything but `null` into it
 * today; declaring it `v.null()` would make the query throw the day something
 * does.
 */
export const getConnections = authQuery
    .output(
        v.array(
            v.object({
                _creationTime: v.number(),
                _id: v.id("messengerConnections"),
                connectedAt: v.number(),
                /** Whether a finished run can be announced in this connection's chat (`delivery-target.ts`). */
                deliverable: v.boolean(),
                displayName: v.union(v.string(), v.null()),
                lastMessageAt: v.union(v.number(), v.null()),
                metadata: v.any(),
                /** Whether a platform contact has paired (`/pair <code>`); only a paired contact is answered. */
                paired: v.boolean(),
                /** When the outstanding pairing code expires, if one is outstanding. The code itself is never readable. */
                pairingCodeExpiresAt: v.union(v.number(), v.null()),
                platform: v.union(
                    v.literal("telegram"),
                    v.literal("slack"),
                    v.literal("discord"),
                    v.literal("whatsapp"),
                    v.literal("line"),
                    v.literal("feishu"),
                    v.literal("teams"),
                    v.literal("wechat"),
                ),
                platformChatId: v.union(v.string(), v.null()),
                platformUserId: v.union(v.string(), v.null()),
                platformUsername: v.union(v.string(), v.null()),
                /** Tools for replies: off unless the owner enabled them; `groups` normalised (`messenger/lib/reply-tools.ts`). */
                replyTools: v.object({ enabled: v.boolean(), groups: v.array(v.string()) }),
                status: v.union(v.literal("active"), v.literal("paused"), v.literal("disconnected")),
                userId: v.string(),
            }),
        ),
    )
    .query(async ({ ctx: context }) => {
        const { userId } = context.user;

        const connections = await context.db
            .query("messengerConnections")
            .withIndex("by_user_and_platform", (q) => q.eq("userId", userId))
            .collect();

        return connections.map((c) => {
            return {
                _creationTime: c._creationTime,
                _id: c._id,
                connectedAt: c.connectedAt,
                deliverable: isDeliverable(c),
                displayName: c.displayName ?? null,
                lastMessageAt: c.lastMessageAt ?? null,
                metadata: c.metadata ?? null,
                paired: Boolean(c.platformUserId),
                pairingCodeExpiresAt: c.pairingCodeHash && c.pairingCodeExpiresAt ? c.pairingCodeExpiresAt : null,
                platform: c.platform,
                platformChatId: c.platformChatId ?? null,
                platformUserId: c.platformUserId ?? null,
                platformUsername: c.platformUsername ?? null,
                replyTools: { enabled: c.replyTools?.enabled === true, groups: normalizeReplyToolGroups(c.replyTools?.groups) },
                status: c.status,
                userId: c.userId,
            };
        });
    });

/** A fresh pairing code: its hash and expiry go on the row, the code goes back once to the owner. */
const newPairingCode = async (): Promise<{ code: string; expiresAt: number; hash: string }> => {
    const code = generatePairingCode();

    return { code, expiresAt: Date.now() + PAIRING_CODE_TTL_MS, hash: await hashPairingCode(code) };
};

const vPairingCodeOutput = v.object({ pairingCode: v.string(), pairingCodeExpiresAt: v.number() });

/**
 * Create (or reactivate) a messenger connection.
 *
 * A NEW connection answers nobody until a contact sends `/pair <code>`; the code
 * is returned here, once. A reactivated connection keeps its paired contact and
 * gets no code (`regeneratePairingCode` re-pairs it).
 */
export const createConnection = authMutation
    .use(rateLimit("messenger/connect"))
    .input({
        displayName: v.optional(v.string().max(MAX_LENGTH.short)),
        platform: v.from(messengerPlatformSchema),
    })
    .output(v.object({ connectionId: v.string(), pairingCode: v.union(v.string(), v.null()), pairingCodeExpiresAt: v.union(v.number(), v.null()) }))
    .mutation(async ({ args: { displayName, platform }, ctx: context }) => {
        const { userId } = context.user;

        // Check for existing active connection on this platform
        const existing = await context.db
            .query("messengerConnections")
            .withIndex("by_user_and_platform", (q) => q.eq("userId", userId).eq("platform", platform))
            .first();

        if (existing && existing.status === "active") {
            throw new LunoraError("CONFLICT", `You already have an active ${platform} connection. Disconnect it first.`);
        }

        // Whoever sends the pairing code speaks to the agent as the owner, long after this sign-in.
        await requireLiveSignIn(context);

        // If there's a disconnected one, reactivate it
        if (existing) {
            const pairing = existing.platformUserId ? null : await newPairingCode();

            await context.db.patch(
                "messengerConnections",
                existing._id,
                withoutUndefined({
                    connectedAt: context.now,
                    displayName: displayName ?? existing.displayName,
                    pairingCodeExpiresAt: pairing?.expiresAt,
                    pairingCodeHash: pairing?.hash,
                    status: "active",
                }),
            );

            context.log.event("messenger.create_connection", { platform, reactivated: true });

            return { connectionId: existing._id as string, pairingCode: pairing?.code ?? null, pairingCodeExpiresAt: pairing?.expiresAt ?? null };
        }

        const pairing = await newPairingCode();
        const insertedId = await context.db.insert("messengerConnections", {
            connectedAt: context.now,
            ...(displayName !== undefined && { displayName }),
            pairingCodeExpiresAt: pairing.expiresAt,
            pairingCodeHash: pairing.hash,
            platform,
            status: "active",
            userId,
        });

        // Its webhook names only the connection; this is how it finds the shard.
        await setShardRoute(context, "messenger", insertedId as string, userId);

        context.log.event("messenger.create_connection", { platform, reactivated: false });

        return { connectionId: insertedId as string, pairingCode: pairing.code, pairingCodeExpiresAt: pairing.expiresAt };
    });

/**
 * Issue a new pairing code for one of the caller's connections. This UNPAIRS the
 * current contact: the bot answers nobody until the new code is sent. The code is
 * returned once; only its hash is stored.
 */
export const regeneratePairingCode = authMutation
    .use(rateLimit("messenger/connect"))
    .input({ connectionId: v.id("messengerConnections") })
    .output(vPairingCodeOutput)
    .mutation(async ({ args: { connectionId }, ctx: context }) => {
        const connection = await context.db.get("messengerConnections", connectionId);

        if (!connection || connection.userId !== context.user.userId) {
            throw new LunoraError("NOT_FOUND", "Connection not found");
        }

        await requireLiveSignIn(context);

        // The last unpairing is still stopping the routines and tasks that named this connection, and a chain of jobs is on it.
        // One that has ended without finishing (it gave up) is not waited for: this unpairing starts the clearing again below, as a
        // new episode, which a request that threw could not (a thrown error rolls back what it scheduled).
        if (connection.deliveryClearing === true && (await isClearingChainAlive(context, connection._id))) {
            throw new LunoraError("CONFLICT", "This connection is still being unpaired. Try again in a moment.");
        }

        const pairing = await newPairingCode();
        // A new contact may pair next: nothing announced to the old one carries over. The first batch is cleared here; what is
        // left continues in the background while the connection can be neither delivered to nor paired.
        const cleared = await clearDeliveryBatch(context, connection._id);

        await patchRow(context.db, "messengerConnections", connection, {
            deliveryClearing: cleared ? undefined : true,
            deliveryClearingEpisode: cleared ? undefined : context.now,
            direct: undefined,
            pairingCodeExpiresAt: pairing.expiresAt,
            pairingCodeHash: pairing.hash,
            platformChatId: undefined,
            platformUserId: undefined,
            platformUsername: undefined,
        });

        if (!cleared) {
            await startDeliveryClearing(context, { connectionId: connection._id, episode: context.now, userId: connection.userId });
        }

        context.log.event("messenger.regenerate_pairing_code", { connectionId });

        return { pairingCode: pairing.code, pairingCodeExpiresAt: pairing.expiresAt };
    });

/** Update a messenger connection status (pause/resume/disconnect) */
export const updateConnectionStatus = authMutation
    .use(rateLimit("messenger/disconnect"))
    .input({
        connectionId: v.string().max(MAX_LENGTH.id),
        status: v.from(connectionStatusSchema),
    })
    .mutation(async ({ args: { connectionId, status }, ctx: context }) => {
        const { userId } = context.user;

        const connection = await context.db.get("messengerConnections", connectionId as Id<"messengerConnections">);

        if (!connection) {
            throw new LunoraError("NOT_FOUND", "Connection not found");
        }

        if (connection.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Not your connection");
        }

        await context.db.patch("messengerConnections", connection._id, { status });

        context.log.event("messenger.update_connection_status", { status });
    });

/**
 * Turn tools on or off for a connection's replies and pick their groups. Only
 * the owner, only through the app — nothing a platform message says reaches
 * this setting.
 */
export const updateConnectionReplyTools = authMutation
    .use(rateLimit("messenger/connect"))
    .input({
        connectionId: v.id("messengerConnections"),
        enabled: v.boolean(),
        groups: v
            .array(v.string().max(MAX_LENGTH.short))
            .check((value) => value.length <= MESSENGER_REPLY_TOOL_GROUPS.length, { message: "Too many tool groups" }),
    })
    .output(v.null())
    .mutation(async ({ args: { connectionId, enabled, groups }, ctx: context }) => {
        const connection = await context.db.get("messengerConnections", connectionId);

        if (!connection || connection.userId !== context.user.userId) {
            throw new LunoraError("NOT_FOUND", "Connection not found");
        }

        await context.db.patch("messengerConnections", connection._id, { replyTools: { enabled, groups: normalizeReplyToolGroups(groups) } });

        context.log.event("messenger.update_connection_reply_tools", { enabled, groupCount: groups.length });

        return null;
    });

/** Delete a messenger connection */
export const deleteConnection = authMutation
    .use(rateLimit("messenger/disconnect"))
    .input({
        connectionId: v.string().max(MAX_LENGTH.id),
    })
    .mutation(async ({ args: { connectionId }, ctx: context }) => {
        const { userId } = context.user;

        const connection = await context.db.get("messengerConnections", connectionId as Id<"messengerConnections">);

        if (!connection) {
            throw new LunoraError("NOT_FOUND", "Connection not found");
        }

        if (connection.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Not your connection");
        }

        await context.db.delete("messengerConnections", connection._id);
        await deleteShardRoute(context, "messenger", connection._id);

        // The connection's id is never reused, so a setting left naming it is inert; the rest is cleared in the background, and a
        // record of that stays until it is (the row is gone, so the housekeeping sweep could not find it otherwise).
        if (!(await clearDeliveryBatch(context, connection._id))) {
            await recordDeletedConnectionClearing(context, { connectionId: connection._id, userId });
            await startDeliveryClearing(context, { connectionId: connection._id, userId });
        }

        context.log.event("messenger.delete_connection", { platform: connection.platform });
    });

// ============================================================================
// Internal functions (used by webhook handlers)
// ============================================================================

/**
 * The rate-limit tier of a connection's OWNER, for the inbound webhook path.
 *
 * Webhooks carry no session, so the plan is that of a run with none
 * (`auth/lib/plan.ts`): admins, Pro users and members of a paid organization get
 * premium, everyone else free, and a missing owner falls back to free rather than
 * failing the message.
 */
export const getOwnerRateLimitTier = internalQuery
    .input({ userId: v.string() })
    .output(v.union(v.literal("free"), v.literal("premium")))
    .query(async ({ args: { userId }, ctx }) => {
        const owner = await readUserRunPlan(ctx, userId);

        return getUserTier(owner) === "premium" ? "premium" : "free";
    });

export const getConnectionById = internalQuery
    .input({
        connectionId: v.id("messengerConnections"),
    })
    .query(async ({ args: { connectionId }, ctx }) => ctx.db.get("messengerConnections", connectionId));

export const getConnectionByPlatformChat = internalQuery
    .input({
        platform: v.string(),
        platformChatId: v.string(),
    })
    .query(async ({ args: { platform, platformChatId }, ctx }) => {
        // `platform` arrives as a bare string (webhook path segment) but the index
        // is keyed on the literal union, so narrow before querying.
        const parsed = messengerPlatformSchema.safeParse(platform);

        if (!parsed.ok) {
            return null;
        }

        return ctx.db
            .query("messengerConnections")
            .withIndex("by_platform_and_chatId", (q) => q.eq("platform", parsed.value).eq("platformChatId", platformChatId))
            .first();
    });

export const getConnectionByPlatformUser = internalQuery
    .input({
        platform: v.string(),
        platformUserId: v.string(),
    })
    .query(async ({ args: { platform, platformUserId }, ctx }) => {
        // See `getConnectionByPlatformChat`: the index needs the literal union.
        const parsed = messengerPlatformSchema.safeParse(platform);

        if (!parsed.ok) {
            return null;
        }

        return ctx.db
            .query("messengerConnections")
            .withIndex("by_platform_and_userId", (q) => q.eq("platform", parsed.value).eq("platformUserId", platformUserId))
            .first();
    });

/**
 * Bind the sender of a `/pair <code>` message to an UNPAIRED connection when the
 * code matches and has not expired. Check and write share one transaction, and
 * the code is consumed, so two racing senders cannot both pair.
 */
export const pairConnection = internalMutation
    .input({
        codeHash: v.string(),
        connectionId: v.id("messengerConnections"),
        /** The pairing message came from a one-to-one chat. */
        direct: v.optional(v.boolean()),
        displayName: v.optional(v.string()),
        platformChatId: v.string(),
        platformUserId: v.string(),
        platformUsername: v.optional(v.string()),
    })
    .output(v.boolean())
    .mutation(async ({ args: { codeHash, connectionId, direct, displayName, platformChatId, platformUserId, platformUsername }, ctx }) => {
        const connection = await ctx.db.get("messengerConnections", connectionId);

        // Only a valid, unexpired code for a connection nobody has paired yet goes further: a stranger's message to the bot starts nothing.
        if (
            !connection ||
            connection.platformUserId ||
            !connection.pairingCodeHash ||
            !connection.pairingCodeExpiresAt ||
            connection.pairingCodeExpiresAt < ctx.now ||
            !timingSafeEqual(connection.pairingCodeHash, codeHash)
        ) {
            return false;
        }

        // Pairing waits for the cleanup of the last unpairing. If the chain of jobs doing it has ended without finishing, this attempt (the
        // owner's own, with a valid code) starts it again, in the same episode: it does not pair this time, and returns, so the restart is kept.
        if (connection.deliveryClearing === true) {
            if (!(await isClearingChainAlive(ctx, connection._id))) {
                await startDeliveryClearing(ctx, { connectionId: connection._id, episode: connection.deliveryClearingEpisode, userId: connection.userId });
            }

            return false;
        }

        await patchRow(ctx.db, "messengerConnections", connection, {
            pairingCodeExpiresAt: undefined,
            pairingCodeHash: undefined,
            platformChatId,
            platformUserId,
            ...(direct !== undefined && { direct }),
            ...(platformUsername && { platformUsername }),
            ...(displayName && { displayName }),
        });

        return true;
    });

export const touchConnection = internalMutation
    .input({
        connectionId: v.id("messengerConnections"),
    })
    .mutation(async ({ args: { connectionId }, ctx }) => {
        await ctx.db.patch("messengerConnections", connectionId, { lastMessageAt: ctx.now });
    });

/**
 * A one-to-one message arrived in `chatId`: the connection is `direct` only while that is the chat it is paired in, so a
 * group or any other chat never makes it deliverable.
 */
export const markConnectionDirect = internalMutation
    .input({ chatId: v.string(), connectionId: v.id("messengerConnections") })
    .output(v.null())
    .mutation(async ({ args: { chatId, connectionId }, ctx }) => {
        const connection = await ctx.db.get("messengerConnections", connectionId);

        if (connection && connection.direct !== true && connection.platformChatId === chatId) {
            await ctx.db.patch("messengerConnections", connectionId, { direct: true });
        }

        return null;
    });

/**
 * The chat's thread that is not deleted. A deleted thread keeps its `externalThreadId` and a later message starts a new one
 * under the same id, so the newest rows come first and the first live one wins. A restored thread keeps its old place in
 * the index, so any number of newer deleted ones may sit above it: the lookup pages on until a live row or the end.
 */
const liveMessengerThread = async (ctx: Pick<MutationCtx, "db">, userId: string, externalThreadId: string): Promise<Doc<"threads"> | undefined> => {
    let cursor: string | null = null;

    for (;;) {
        const { continueCursor, isDone, page } = await ctx.db
            .query("threads")
            .withIndex("by_userId_externalThreadId", (q) => q.eq("userId", userId).eq("externalThreadId", externalThreadId))
            .order("desc")
            .paginate({ cursor, numItems: 10 });
        const live = page.find((thread) => !thread.deleted);

        if (live || isDone) {
            return live;
        }

        cursor = continueCursor;
    }
};

export const findOrCreateMessengerThread = internalMutation
    .input({
        externalThreadId: v.string(),
        messengerConnectionId: v.id("messengerConnections"),
        source: v.string(),
        title: v.optional(v.string()),
        userId: v.string(),
    })
    .mutation(async ({ args: { externalThreadId, messengerConnectionId, source, title, userId }, ctx }) => {
        const existing = await liveMessengerThread(ctx, userId, externalThreadId);

        if (existing) {
            // A reply reads its tool setting from the thread's connection, so a chat that was paired again (a deleted
            // connection's id is never reused) must follow the connection its messages now arrive on.
            if (existing.messengerConnectionId !== messengerConnectionId) {
                await ctx.db.patch("threads", existing._id, { messengerConnectionId });
            }

            return { isNew: false, threadId: existing._id };
        }

        // Create a new thread
        const threadId = await insertThread(ctx.db, {
            externalThreadId,
            messengerConnectionId,
            source,
            status: "active",
            tags: [source],
            title: title ?? `${source.charAt(0).toUpperCase() + source.slice(1)} Chat`,
            updatedAt: ctx.now,
            userId,
        });

        return { isNew: true, threadId };
    });

/** A failed send of the `/new` or `/stop` answer is tried again a few times; the action re-reads the pairing each time and sends nothing if it changed. */
const ANSWER_RETRY: RetryPolicy = { backoff: "exponential", baseMs: 2000, maxAttempts: 4 };

/**
 * Messages scanned for the sender's newest and any still-pending one. `/new` looks at as many for a message that came in after
 * it: a reply with tools writes a row for each step and each tool result, so this reaches well past one reply.
 */
const REPLY_SCAN = 40;

const resetOutcome = async (
    ctx: MutationCtx,
    { clientId, externalThreadId, receivedAt, userId }: { clientId: string; externalThreadId: string; receivedAt: number; userId: string },
): Promise<MessengerResetOutcome> => {
    const thread = await liveMessengerThread(ctx, userId, externalThreadId);

    if (!thread) {
        return "nothing";
    }

    // A locked chat is never answered from a messenger, whatever else is true of it.
    if (isThreadLocked(thread)) {
        return "silent";
    }

    const newest = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", thread._id))
        .order("desc")
        .take(REPLY_SCAN);

    if (newest.some((row) => row._creationTime > receivedAt && (row.message as { role?: string } | undefined)?.role === "user")) {
        return "overtaken";
    }

    // A headless reply saves its own pending row before the model is called, and `clearContextRowHandler` sees only a streamed
    // reply (a stream row) and a prompt with no reply row: for this one, the pending row is the sign a reply is being written.
    if (newest[0]?.status === "pending" && ctx.now - newest[0]._creationTime < MESSENGER_PENDING_STALE_MS) {
        return "busy";
    }

    try {
        await clearContextRowHandler(ctx, { clientId, threadId: thread._id, userId });

        return "reset";
    } catch (error) {
        // Only the refusals `/clear` names are answered; anything else is not this command's to explain, and is thrown on.
        if (!(error instanceof LunoraError)) {
            throw error;
        }

        const code = (error.data as { code?: unknown } | undefined)?.code;

        if (error.code === "CONFLICT" && code === CONTEXT_CLEAR_CONFLICT.alreadyMade) {
            return "repeat";
        }

        if (error.code === "CONFLICT" && code === CONTEXT_CLEAR_CONFLICT.summarising) {
            return "summarising";
        }

        if (error.code === "CONFLICT" && code === CONTEXT_CLEAR_CONFLICT.replyRunning) {
            return "busy";
        }

        if (error.code === "BAD_REQUEST") {
            return "unavailable";
        }

        if (error.code === "FORBIDDEN" && code === THREAD_LOCKED_CODE) {
            return "silent";
        }

        throw error;
    }
};

/**
 * `/new` (`lib/chat-commands.ts`): the web's `/clear` for the chat `externalThreadId` names, with the same gates and the
 * same reset row (`chat/context-reset.ts`). A chat with no thread has nothing to clear, and this never creates one.
 * `clientId` is the inbound message, so a repeated delivery is refused by its own claim and writes no second row.
 *
 * The pairing is read again HERE, at the write: the webhook checked a snapshot, and a pairing reset that committed since
 * must not leave a former contact able to reset the owner's chat. The answer is scheduled in this same transaction, so a
 * reset that is written is never left without its confirmation; the job retries a failed send (`ANSWER_RETRY`).
 * `receivedAt` is when the command reached the webhook: a message of the chat saved after it has already taken its place
 * in the thread, and a reset now would leave it on the old side of the divider, so the command is refused (`overtaken`).
 */
export const resetMessengerChat = internalMutation
    .input({
        // The whole answer is marked: the log masks by the name of an argument, and the LINE reply token is one of its members.
        answer: v.sensitive(
            v.object({
                inboundAt: v.optional(v.number()),
                platform: messengerPlatformSchema,
                platformChatId: v.string(),
                platformThreadTs: v.optional(v.string()),
                replyToId: v.optional(v.string()),
                replyToken: v.optional(v.string()),
                serviceUrl: v.optional(v.string()),
            }),
        ),
        clientId: v.string(),
        connectionId: v.id("messengerConnections"),
        externalThreadId: v.string(),
        platformUserId: v.string(),
        receivedAt: v.number(),
        userId: v.string(),
    })
    .output(vMessengerResetOutcome)
    .mutation(
        async ({ args: { answer, clientId, connectionId, externalThreadId, platformUserId, receivedAt, userId }, ctx }): Promise<MessengerResetOutcome> => {
            const connection = await ctx.db.get("messengerConnections", connectionId);
            const outcome =
                connection?.userId === userId && connection.platformUserId === platformUserId
                    ? await resetOutcome(ctx, { clientId, externalThreadId, receivedAt, userId })
                    : "silent";
            const text = newCommandReply(outcome, answer.platform);

            if (text !== undefined) {
                await runAfterOnShard(
                    ctx.scheduler,
                    0,
                    internal.messenger.respond.sendChatCommandReply,
                    { ...answer, command: "new", connectionId, platformUserId, text, userId },
                    userId,
                    ANSWER_RETRY,
                );
            }

            return outcome;
        },
    );

/** The `/stop` claim for the run that started at `run`, or for the reply not yet started to the message `before`: the key names its target, so a stop never reaches a later reply. */
const stopKey = (threadId: Id<"threads">, target: { before: string } | { run: number }): string =>
    "run" in target ? `${threadId}:${String(target.run)}` : `${threadId}:before:${target.before}`;

const stopOutcome = async (ctx: MutationCtx, { externalThreadId, userId }: { externalThreadId: string; userId: string }): Promise<MessengerStopOutcome> => {
    const thread = await liveMessengerThread(ctx, userId, externalThreadId);

    if (!thread) {
        return "nothing";
    }

    // A locked chat is never answered from a messenger: its run state is not told either.
    if (isThreadLocked(thread)) {
        return "silent";
    }

    const runClaimedAt = await claimedAtOf(ctx, MESSENGER_RUN_SCOPE, thread._id);
    let target: { before: string } | { run: number };

    if (runClaimedAt === null) {
        // No run yet, but the newest row is a message of the sender with no reply after it: the reply is on its way (the media is
        // still being stored, or the action has not reached the model). It is stopped before it starts.
        const [newest] = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", thread._id))
            .order("desc")
            .take(1);

        if (!newest || (newest.message as { role?: string } | undefined)?.role !== "user" || ctx.now - newest._creationTime >= MESSENGER_PENDING_STALE_MS) {
            return "nothing";
        }

        target = { before: newest._id };
    } else {
        target = { run: runClaimedAt };
    }

    return (await claimOnce(ctx, MESSENGER_STOP_SCOPE, stopKey(thread._id, target), MESSENGER_RUN_TTL_MS, userId)) ? "stopped" : "stopping";
};

/**
 * `/stop` (`lib/chat-commands.ts`): asks the reply being written for this chat to stop. It never creates a thread, and it
 * reads the pairing again here, at the write, as `/new` does; a locked chat gets no answer. A reply is stopped by a claim that
 * names it (the run's marker, or the message it answers when it has not started), so it can never apply to a later reply.
 * The reply reads the claim between steps and again before it sends (`respond.ts`); the model call already running is not
 * cancelled, so it is still charged. The answer is scheduled in this transaction and retried, as `/new`'s.
 */
export const stopMessengerChat = internalMutation
    .input({
        // The whole answer is marked: the log masks by the name of an argument, and the LINE reply token is one of its members.
        answer: v.sensitive(
            v.object({
                inboundAt: v.optional(v.number()),
                platform: messengerPlatformSchema,
                platformChatId: v.string(),
                platformThreadTs: v.optional(v.string()),
                replyToId: v.optional(v.string()),
                replyToken: v.optional(v.string()),
                serviceUrl: v.optional(v.string()),
            }),
        ),
        connectionId: v.id("messengerConnections"),
        externalThreadId: v.string(),
        platformUserId: v.string(),
        userId: v.string(),
    })
    .output(vMessengerStopOutcome)
    .mutation(async ({ args: { answer, connectionId, externalThreadId, platformUserId, userId }, ctx }): Promise<MessengerStopOutcome> => {
        const connection = await ctx.db.get("messengerConnections", connectionId);
        const outcome =
            connection?.userId === userId && connection.platformUserId === platformUserId ? await stopOutcome(ctx, { externalThreadId, userId }) : "silent";
        const text = stopCommandReply(outcome);

        if (text !== undefined) {
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.messenger.respond.sendChatCommandReply,
                { ...answer, command: "stop", connectionId, platformUserId, text, userId },
                userId,
                ANSWER_RETRY,
            );
        }

        return outcome;
    });

/** Whether `/stop` has been asked for the reply that runs as `runClaimedAt`, or that answers `newestUserMessageId` and has not started. */
export const stopRequested = internalQuery
    .input({ newestUserMessageId: v.optional(v.string()), runClaimedAt: v.optional(v.number()), threadId: v.id("threads") })
    .output(v.boolean())
    .query(
        async ({ args: { newestUserMessageId, runClaimedAt, threadId }, ctx }) =>
            (runClaimedAt !== undefined && (await hasClaim(ctx, MESSENGER_STOP_SCOPE, stopKey(threadId, { run: runClaimedAt })))) ||
            (newestUserMessageId !== undefined && (await hasClaim(ctx, MESSENGER_STOP_SCOPE, stopKey(threadId, { before: newestUserMessageId })))),
    );

/** A stored attachment as a message part: a `storage:` reference, signed when the message is read. */
const vStoredMediaPart = v.union(
    v.object({ image: v.string(), mediaType: v.string(), type: v.literal("image") }),
    v.object({ data: v.string(), filename: v.optional(v.string()), mediaType: v.string(), type: v.literal("file") }),
);

/**
 * A messenger row's content as it is stored in `threadId`: the thread owner's sensitive terms are masked when the thread is shared
 * (`maskRowsOnThisShard`), and `maskOwner` names whose terms they were. A bot's thread lives on its owner's shard, so the terms are
 * always readable here; a thread that is not there keeps the row as it is, and the insert or patch that follows finds the same gap.
 */
const maskedForThread = async <ROW extends { message?: unknown; text?: string }>(
    ctx: Parameters<typeof maskRowsOnThisShard>[0],
    threadId: Id<"threads">,
    ownerId: string,
    row: ROW,
): Promise<ROW & { maskOwner?: string }> => {
    const thread = await ctx.db.get("threads", threadId);

    if (!thread) {
        return row;
    }

    const masked = await maskRowsOnThisShard(ctx, thread, ownerId, [row]);

    if (!masked) {
        throw new LunoraError("INTERNAL", "The message was not saved: the thread's owner is not served on this shard.");
    }

    return { ...masked.rows[0]!, ...(masked.maskOwner !== undefined && { maskOwner: masked.maskOwner }) };
};

/**
 * Save a sender's message, in the webhook — so every message takes its place
 * in the thread in ARRIVAL order. A media message is saved `pending` there
 * (its caption only) and completed by the reply action once its attachments
 * are stored ({@link completeMessengerMessage}): `parts` for what the model
 * reads directly (images, PDFs) and `fileIds` for every stored file, which is
 * what lets a part be signed (`agent/stored-media.ts`) and keeps the files
 * counted while the message exists.
 */
export const saveMessengerMessage = internalMutation
    .input({
        fileIds: v.optional(v.array(v.id("chatFiles"))),
        parts: v.optional(v.array(vStoredMediaPart)),
        /** A media message whose attachments are still being downloaded. */
        pending: v.optional(v.boolean()),
        text: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .output(v.object({ messageId: v.id("messages"), order: v.number() }))
    .mutation(async ({ args: { fileIds, parts, pending, text, threadId, userId }, ctx }) => {
        // Get next order number
        const lastMessage = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .order("desc")
            .first();

        const order = lastMessage ? (lastMessage.order ?? 0) + 1 : 0;
        const attached = fileIds && fileIds.length > 0 ? fileIds : undefined;
        const messageId = await insertMessageRow(
            ctx.db,
            await maskedForThread(ctx, threadId, userId, {
                ...(attached && { fileIds: attached }),
                message: {
                    content: [...(text ? [messengerTextPart(text)] : []), ...(parts ?? [])],
                    role: "user" as const,
                },
                order,
                status: pending ? ("pending" as const) : ("success" as const),
                stepOrder: 0,
                text,
                threadId,
                tool: false,
                userId,
            }),
        );

        if (attached) {
            await changeMessageFiles(ctx, threadId, [], attached);
        }

        // Update thread timestamp
        await patchThread(ctx.db, threadId, { updatedAt: ctx.now });

        return { messageId, order };
    });

/**
 * Complete a media message the webhook saved `pending`: its stored
 * attachments go in after the text, in the place it already holds. `false`
 * when the row is gone (the thread was deleted meanwhile).
 */
export const completeMessengerMessage = internalMutation
    .input({
        fileIds: v.optional(v.array(v.id("chatFiles"))),
        messageId: v.id("messages"),
        parts: v.optional(v.array(vStoredMediaPart)),
        text: v.string(),
    })
    .output(v.boolean())
    .mutation(async ({ args: { fileIds, messageId, parts, text }, ctx }) => {
        const row = await ctx.db.get("messages", messageId);

        if (!row) {
            return false;
        }

        const attached = fileIds && fileIds.length > 0 ? fileIds : undefined;

        await patchMessage(
            ctx.db,
            messageId,
            await maskedForThread(ctx, row.threadId, row.userId ?? "", {
                ...(attached && { fileIds: attached }),
                message: { content: [...(text ? [messengerTextPart(text)] : []), ...(parts ?? [])], role: "user" as const },
                status: "success" as const,
                text,
            }),
        );

        if (attached) {
            await changeMessageFiles(ctx, row.threadId, (row.fileIds ?? []) as Id<"chatFiles">[], attached);
        }

        return true;
    });

/**
 * A media message still `pending` after this long is taken as abandoned (its
 * reply action died), so it no longer holds back the thread's replies.
 */
export const MESSENGER_PENDING_STALE_MS = 10 * 60 * 1000;

const MESSENGER_REPLY_SCOPE = "messenger-reply";

/** Pure: which of the thread's newest rows (newest first) a reply may answer now — see {@link claimThreadReply}. */
export const planThreadReply = (
    rows: ReadonlyArray<{ _creationTime: number; _id: string; message?: unknown; status: string }>,
    now: number,
): { newestUserMessageId: string } | { waitFor: "pending-media" } | undefined => {
    const users = rows.filter((row) => (row.message as { role?: string } | undefined)?.role === "user");

    if (users.some((row) => row.status === "pending" && now - row._creationTime < MESSENGER_PENDING_STALE_MS)) {
        return { waitFor: "pending-media" };
    }

    const [newest] = users;

    return newest ? { newestUserMessageId: newest._id } : undefined;
};

/**
 * Whether this reply action should answer now, and to what. Messages arrive
 * one reply action each, but a burst gets ONE reply: the first action to
 * find nothing still being downloaded claims the thread's newest message and
 * answers everything up to it; the others find the claim taken. While a media
 * message is still pending nobody answers — its own action answers once it
 * is complete, so "photo, then text" is answered once, with the photo.
 */
export const claimThreadReply = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.union(v.object({ claimed: v.literal(true), newestUserMessageId: v.string() }), v.object({ claimed: v.literal(false) })))
    .mutation(async ({ args: { threadId, userId }, ctx }) => {
        // A locked chat is never answered from a messenger: no reply, no claim, no read.
        const thread = await ctx.db.get("threads", threadId);

        if (!thread || isThreadLocked(thread)) {
            return { claimed: false as const };
        }

        const rows = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .order("desc")
            .take(REPLY_SCAN);
        const plan = planThreadReply(rows, ctx.now);

        if (!plan || "waitFor" in plan) {
            return { claimed: false as const };
        }

        const claimed = await claimOnce(ctx, MESSENGER_REPLY_SCOPE, `${threadId}:${plan.newestUserMessageId}`, MESSENGER_CLAIM_TTL_MS, userId);

        return claimed ? { claimed: true as const, newestUserMessageId: plan.newestUserMessageId } : { claimed: false as const };
    });

const PAUSED_NOTICE_SCOPE = "messenger-paused";

/** Whether this chat is still to be told about the pause that began at `since`: once per pause and chat. */
export const claimPausedNotice = internalMutation
    .input({ since: v.number(), threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args: { since, threadId, userId }, ctx }) =>
        claimOnce(ctx, PAUSED_NOTICE_SCOPE, `${threadId}:${String(since)}`, AI_DISCLOSURE_CLAIM_TTL_MS, userId),
    );

const AI_DISCLOSURE_SCOPE = "messenger-ai-disclosure";

/** Whether a chat has already been told its replies come from an AI. */
export const aiDisclosureSent = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args: { threadId }, ctx }) => await hasClaim(ctx, AI_DISCLOSURE_SCOPE, threadId));

/**
 * Record that a chat has been told. Called only after the disclosure-bearing
 * reply was delivered, so a refused or crashed send leaves the chat still due.
 * A concurrent sender that also got through just finds it set.
 */
export const markAiDisclosed = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { threadId, userId }, ctx }) => {
        await claimOnce(ctx, AI_DISCLOSURE_SCOPE, threadId, AI_DISCLOSURE_CLAIM_TTL_MS, userId);

        return null;
    });

/**
 * Append an assistant-side note to a messenger thread — used when a reply could
 * not be delivered (e.g. WhatsApp's 24h window had closed), so the bot owner
 * sees why the sender got no answer.
 */
export const saveMessengerNotice = internalMutation
    .input({
        text: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args: { text, threadId, userId }, ctx }) => {
        const lastMessage = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .order("desc")
            .first();

        await insertMessageRow(
            ctx.db,
            await maskedForThread(ctx, threadId, userId, {
                message: {
                    content: [{ text, type: "text" as const }],
                    role: "assistant" as const,
                },
                order: lastMessage ? (lastMessage.order ?? 0) + 1 : 0,
                status: "success" as const,
                stepOrder: 0,
                text,
                threadId,
                tool: false,
                userId,
            }),
        );

        return null;
    });

/** Messages scanned for media, newest first — well past what a reply's context window holds. */
const RECENT_MEDIA_SCAN = 40;

const partTypesOf = (content: unknown): unknown[] => (Array.isArray(content) ? content.map((part) => (part as { type?: unknown } | null)?.type) : []);

/**
 * What the thread's recent messages carry for the model to read: `files` when any holds a file part, else `images`
 * when any holds an image. A reply to such a thread needs a model that reads them — the older ones are still in its
 * context after the sender goes back to plain text.
 */
export const threadRecentMedia = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.union(v.literal("files"), v.literal("images"), v.literal("none")))
    .query(async ({ args: { threadId }, ctx }) => {
        // The window the context builder sends the model, cut where a reset (`/new`) starts it again: a file from before the reset
        // is no longer sent, and one inside the window must move the reply to a model that reads it.
        // Only `success` rows: the builder reads those alone, so a failed or pending row must not use up a place in the window.
        const successRows = async (tool: boolean) =>
            await ctx.db
                .query("messages")
                .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadId).eq("status", "success").eq("tool", tool))
                .order("desc")
                .take(DEFAULT_RECENT_MESSAGES);
        const window = [...(await successRows(false)), ...(await successRows(true))]
            .toSorted((a, b) => b.order - a.order || b.stepOrder - a.stepOrder)
            .slice(0, DEFAULT_RECENT_MESSAGES);
        const resetAt = window.findIndex((row) => isContextResetRow(row));
        const recent = resetAt === -1 ? window : window.slice(0, resetAt);

        const types = new Set(recent.flatMap((row) => partTypesOf((row.message as { content?: unknown } | undefined)?.content)));

        if (types.has("file")) {
            return "files";
        }

        return types.has("image") ? "images" : "none";
    });

/**
 * The files the latest reply produced — image and file parts of the
 * assistant rows after the last user message — to send back to the sender.
 * Only storage the thread's owner holds a grant for is returned, so a reply
 * cannot hand out someone else's file.
 */
export const listReplyMedia = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.array(v.object({ filename: v.optional(v.string()), key: v.string(), mediaType: v.string() })))
    .query(async ({ args: { threadId, userId }, ctx }) => {
        const recent = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .order("desc")
            .take(RECENT_MEDIA_SCAN);
        const found: { filename?: string; key: string; mediaType: string }[] = [];

        for (const row of recent) {
            const message = row.message as { content?: unknown; role?: string } | undefined;

            if (message?.role === "user") {
                break;
            }

            if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                continue;
            }

            const media = (message.content as { data?: unknown; filename?: unknown; image?: unknown; mediaType?: unknown; type?: unknown }[]).filter(
                (part) => part.type === "image" || part.type === "file",
            );

            for (const part of media) {
                const reference = part.type === "image" ? part.image : part.data;

                if (isStorageRef(reference) && typeof part.mediaType === "string") {
                    found.push({
                        ...(typeof part.filename === "string" && { filename: part.filename }),
                        key: reference.slice(STORAGE_REF_PREFIX.length),
                        mediaType: part.mediaType,
                    });
                }
            }
        }

        const owned = await ownedStorageKeys(
            ctx.db,
            userId,
            found.map((file) => file.key),
        );

        // Rows were read newest first; send in the order they were written.
        return found
            .filter((file) => owned.has(file.key))
            .toReversed()
            .slice(0, MESSENGER_MAX_OUTBOUND_FILES);
    });

/**
 * The reply-tool setting of the connection a messenger thread belongs to — read
 * from the thread's own `messengerConnectionId`, never from anything the
 * inbound message carried. `null` (no tools) unless thread and connection are
 * both the owner's.
 */
export const getReplyToolSetting = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.union(v.null(), v.object({ enabled: v.boolean(), groups: v.optional(v.array(v.string())) })))
    .query(async ({ args: { threadId, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);

        if (!thread || thread.userId !== userId || !thread.messengerConnectionId) {
            return null;
        }

        const connection = await ctx.db.get("messengerConnections", thread.messengerConnectionId);

        if (!connection || connection.userId !== userId || !connection.replyTools) {
            return null;
        }

        return { enabled: connection.replyTools.enabled, ...(connection.replyTools.groups && { groups: connection.replyTools.groups }) };
    });

/**
 * Charge a tool-enabled reply as one headless round (`tasks/account.ts:chargeRound`):
 * the owner's daily chat quota and the headless-runs ceiling, admins exempt.
 * Tools inside it charge their own buckets (image generation), and the model
 * calls are billed as credits by the gateway, as in the web chat.
 * `"unavailable"` for an owner who may not run headless work (anonymous, gone).
 */
export const chargeReplyToolRound = internalMutation
    .input({ userId: v.string() })
    .output(v.union(v.literal("charged"), v.literal("limit"), v.literal("unavailable")))
    .mutation(async ({ args: { userId }, ctx }) => {
        const account = await loadTaskAccount(ctx, userId);

        if (!account || taskAccessProblem(account)) {
            return "unavailable" as const;
        }

        return (await chargeRound(ctx, userId, account)) ? ("charged" as const) : ("limit" as const);
    });
