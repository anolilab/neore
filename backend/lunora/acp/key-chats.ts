/**
 * A chat on the person's computer started, or written to, with one of their API keys. Internal: the public API's routes are the only callers, and an API key
 * reaches no procedure of the app itself.
 *
 * Nothing here decides again what a person's own start or send decides: the start is `startHostSessionFor` and the message `sendToHostFor`, in one transaction.
 * What a key adds is its origin (`lib/origin.ts`), taken from the key's own row, and what it may not do: no chat others can read or write in, no more than
 * `maxTurns` ({@link ORIGINS}) turns on one computer, no guidance, no steer, no edit of an earlier prompt.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isOpenToOthers } from "../agent/others-words";
import { readUserRunPlan } from "../auth/lib/plan";
import { assertNotPaused } from "../chat/lib/pause-scope";
import { isKeyStartCapable, keySwitchOf } from "../devices/lib/state";
import { claimFence, claimRow, recordClaimResult } from "../lib/claim-once";
import { sha256Hex } from "../lib/crypto";
import { checkRateLimit, getUserTier } from "../lib/rate-limiter";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { firstMessageRefusal, promptRefusal, readPrompt, type SendRefusalOutcome } from "./lib/first-message";
import { isHostRunThread } from "./lib/host-thread";
import { liveKeyOf } from "./lib/key-origin";
import { namesCommand, ORIGINS, originTurnsOn, refusalText, type TurnOrigin } from "./lib/origin";
import { sessionOfThread } from "./lib/sessions";
import { hostStartError, OUTDATED_NOTICE } from "./lib/start";
import { startHostSessionFor } from "./remote";
import { sendToHostFor } from "./send";
import { vStartModelChoice } from "./validators";

/** A caller's id for one request answers for a day, as an `Idempotency-Key` does. */
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_SCOPE = "key-chat";

const vSent = v.object({ duplicate: v.optional(v.literal(true)), messageId: v.string(), streamId: v.string(), threadId: v.string() });

type Sent = Infer<typeof vSent>;

/** Why a message was not taken. Returned and not thrown: what a refused send began (a session that loads again) stays, as for the person's own. */
const vSendRefusal = v.object({
    refused: v.union(
        v.literal("busy"),
        v.literal("empty"),
        v.literal("id_reused"),
        v.literal("key_revoked"),
        v.literal("key_starts_off"),
        v.literal("key_turns_full"),
        v.literal("left_organization"),
        v.literal("names_command"),
        v.literal("not_allowed"),
        v.literal("not_found"),
        v.literal("offline"),
        v.literal("outdated"),
        v.literal("rate_limited"),
        v.literal("session_ended"),
        v.literal("session_starting"),
        v.literal("shared"),
        v.literal("too_large"),
        v.literal("turn_running"),
    ),
});

type SendRefusal = Infer<typeof vSendRefusal>["refused"];

/** What each outcome of the person's own send means to a caller with a key. One it cannot do anything about, or never gets, reads as the session being over. */
const SEND_OUTCOMES: Readonly<Record<SendRefusalOutcome, SendRefusal>> = {
    busy: "busy",
    context_unsupported: "session_ended",
    duplicate: "session_ended",
    earlier_session: "session_ended",
    fork_pending: "busy",
    left_organization: "left_organization",
    locked: "not_found",
    moving: "busy",
    not_allowed: "not_allowed",
    not_found: "not_found",
    offline: "offline",
    outdated: "outdated",
    rate_limited: "rate_limited",
    session_ended: "session_ended",
    session_starting: "session_starting",
    steered: "session_ended",
    too_large: "too_large",
    turn_not_running: "session_ended",
    turn_running: "turn_running",
    worker_thread: "not_allowed",
};

/** The refusals only a start by a key gets, beside those of any start (`HOST_START_CODES`): the public API words them, and no client of the app sees one. */
const KEY_START_CODES = {
    id_reused: "HOST_START_ID_REUSED",
    key_revoked: "HOST_START_KEY_REVOKED",
    key_starts_off: "HOST_START_KEY_STARTS_OFF",
    key_turns_full: "HOST_START_KEY_TURNS_FULL",
    names_command: "HOST_START_NAMES_COMMAND",
} as const;

const keyStartError = (refusal: keyof typeof KEY_START_CODES, message: string): LunoraError =>
    new LunoraError("BAD_REQUEST", message, { data: { code: KEY_START_CODES[refusal] } });

/** One request by the caller's own id: what an earlier try made, or a way to record what this one makes. */
const requestOf = async (ctx: MutationCtx, args: { apiKeyId: string; asked: unknown; requestId: string; userId: string }) => {
    const claimKey = `${args.apiKeyId}:${args.requestId}`;
    const fingerprint = await sha256Hex(JSON.stringify(args.asked));
    const taken = await claimRow(ctx, REQUEST_SCOPE, claimKey);

    return {
        earlier: taken?.result === undefined ? undefined : (JSON.parse(taken.result) as { fingerprint: string; sent: Sent }),
        fingerprint,
        record: async (sent: Sent): Promise<void> => {
            const claimedAt = await claimFence(ctx, REQUEST_SCOPE, claimKey, { ttlMs: REQUEST_TTL_MS, userId: args.userId });

            if (claimedAt !== null) {
                await recordClaimResult(ctx, REQUEST_SCOPE, claimKey, claimedAt, JSON.stringify({ fingerprint, sent }));
            }
        },
    };
};

const vIds = { apiKeyId: v.string().max(MAX_LENGTH.id), requestId: v.string().min(1).max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) };

/** Hands the message to the chat, as the person's own send does but for its origin. */
const sendAs = async (
    ctx: MutationCtx,
    { origin, text, threadId, userId }: { origin: TurnOrigin; text: string; threadId: string; userId: string },
): Promise<Sent | { outcome: SendRefusalOutcome }> => {
    const { plan } = await readUserRunPlan(ctx, userId);
    const sent = await sendToHostFor(ctx, {
        origin,
        plan: getUserTier({ plan }) === "premium" ? "premium" : "free",
        requestId: ctx.newId(),
        text,
        threadId,
        userId,
    });

    return sent.outcome === "sent" ? { messageId: sent.messageId, streamId: sent.streamId, threadId } : { outcome: sent.outcome };
};

/**
 * Starts an agent the person approved for a folder of one of their computers and hands it the message. Every refusal is thrown with its code (`HOST_START_CODES`,
 * `KEY_START_CODES`, `HOST_START_OUT_OF_SCOPE`), which rolls the chat, its session and both calls back.
 */
export const startWithKey = internalMutation
    .input({
        ...vIds,
        agentKey: v.string().max(128),
        deviceId: v.string().max(MAX_LENGTH.id),
        folderId: v.string().max(128),
        model: v.optional(vStartModelChoice),
        projectId: v.optional(v.string().max(MAX_LENGTH.id)),
        text: v.string().max(100_000),
    })
    .output(vSent)
    .mutation(async ({ args, ctx }) => {
        const { agentKey, apiKeyId, folderId, model, requestId, userId } = args;
        const key = await liveKeyOf(ctx, userId, apiKeyId);

        if (key === null) {
            throw keyStartError("key_revoked", refusalText("key_revoked", "api_key"));
        }

        const read = readPrompt(args.text);

        if ("refused" in read) {
            throw promptRefusal(read.refused);
        }

        if (namesCommand(read.text, agentKey)) {
            throw keyStartError("names_command", refusalText("names_command", "api_key"));
        }

        const asked = { agentKey, deviceId: args.deviceId, folderId, model: model ?? null, projectId: args.projectId ?? null, text: read.text };
        const request = await requestOf(ctx, { apiKeyId, asked, requestId, userId });

        if (request.earlier !== undefined) {
            if (request.earlier.fingerprint !== request.fingerprint) {
                throw keyStartError("id_reused", "That request id was already used for another request.");
            }

            return { ...request.earlier.sent, duplicate: true as const };
        }

        await assertNotPaused(ctx, { userId });

        const deviceId = ctx.db.normalizeId("devices", args.deviceId);

        if (deviceId === null) {
            throw hostStartError("not_approved", "No such computer, or that agent is not approved for that folder there.");
        }

        const projectId = args.projectId === undefined ? undefined : ctx.db.normalizeId("projects", args.projectId);

        if (projectId === null) {
            throw hostStartError("not_allowed", "Project not found or access denied", "FORBIDDEN");
        }

        const limited = await checkRateLimit(ctx, "hosts/start:free", { key: userId });

        if (!limited.ok) {
            throw hostStartError("rate_limited", "Too many starts in a short time. Try again in a minute.");
        }

        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: deviceId, userId } });
        const refused = device && (await computerRefusal(ctx, device));

        if (refused) {
            throw refused === "outdated" ? hostStartError(refused, OUTDATED_NOTICE) : keyStartError(refused, refusalText(refused, "api_key"));
        }

        const started = await startHostSessionFor(ctx, userId, {
            agentKey,
            // Never the caller's own id: it can come again once its claim has lapsed, and a session of that name would be the earlier chat's.
            clientId: `key:${ctx.newId()}`,
            deviceId,
            folderId,
            origin: { ...key, startsChat: true },
            ...(model !== undefined && { model }),
            ...(projectId !== undefined && { projectId }),
        });

        if (!started.started || started.threadId === undefined) {
            throw hostStartError("busy", "That start is already being made.");
        }

        const sent = await sendAs(ctx, { origin: key, text: read.text, threadId: started.threadId, userId });

        if ("outcome" in sent) {
            throw firstMessageRefusal(sent.outcome);
        }

        await request.record(sent);
        ctx.log.event("acp.start_with_key", { started: true });

        return sent;
    });

/** Whether a computer takes anything from a key now, whatever it is asked: its app, its switch, and how many turns of keys it has already. */
const computerRefusal = async (ctx: MutationCtx, device: Doc<"devices">): Promise<"key_starts_off" | "key_turns_full" | "outdated" | undefined> => {
    if (!isKeyStartCapable(device)) {
        return "outdated";
    }

    if (keySwitchOf(device) === undefined) {
        return "key_starts_off";
    }

    return (await originTurnsOn(ctx, "api_key", device.userId, device._id)) >= ORIGINS.api_key.maxTurns ? "key_turns_full" : undefined;
};

/** Whether a key may write here: a chat of the person's own that runs on a computer, open and theirs alone. Any other reads as missing, but one shared. */
const chatRefusal = (thread: Doc<"threads"> | null, userId: string): "not_found" | "shared" | undefined => {
    if (thread?.userId !== userId || thread.deleted === true || thread.deletingAt !== undefined || !isHostRunThread(thread) || isThreadLocked(thread)) {
        return "not_found";
    }

    // No chat on a computer can be shared today (`refuseHostThread`), but one can belong to a team.
    return thread.teamId !== undefined || isOpenToOthers(thread) ? "shared" : undefined;
};

/** Sends a message into one of the person's chats on a computer. */
export const sendWithKey = internalMutation
    .input({ ...vIds, text: v.string().max(100_000), threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vSent, vSendRefusal))
    .mutation(async ({ args, ctx }) => {
        const { apiKeyId, requestId, userId } = args;
        const key = await liveKeyOf(ctx, userId, apiKeyId);

        if (key === null) {
            return { refused: "key_revoked" as const };
        }

        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const thread = threadId === null ? null : await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: threadId } });
        const refused = chatRefusal(thread, userId);

        if (threadId === null || refused !== undefined) {
            return { refused: refused ?? ("not_found" as const) };
        }

        const read = readPrompt(args.text);

        if ("refused" in read) {
            return read;
        }

        const request = await requestOf(ctx, { apiKeyId, asked: { text: read.text, threadId }, requestId, userId });

        if (request.earlier !== undefined) {
            return request.earlier.fingerprint === request.fingerprint
                ? { ...request.earlier.sent, duplicate: true as const }
                : { refused: "id_reused" as const };
        }

        await assertNotPaused(ctx, { userId });

        const session = await sessionOfThread(ctx, threadId);
        const device = session && (await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } }));

        if (!device) {
            return { refused: "session_ended" as const };
        }

        if (namesCommand(read.text, session.agentKey)) {
            return { refused: "names_command" as const };
        }

        const unavailable = await computerRefusal(ctx, device);

        if (unavailable !== undefined) {
            return { refused: unavailable };
        }

        const sent = await sendAs(ctx, { origin: key, text: read.text, threadId, userId });

        if ("outcome" in sent) {
            return { refused: SEND_OUTCOMES[sent.outcome] };
        }

        await request.record(sent);
        ctx.log.event("acp.send_with_key", { sent: true });

        return sent;
    });
