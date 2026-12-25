/**
 * Secrets the agent hands to the person (`sendSecret`, `chat/tools/send-secret.ts`), the other way round from `request-secret.ts`:
 * the agent made or fetched a credential in its sandbox and the person needs it, but the chat must not keep it.
 *
 * The value goes from the sandbox file to its ciphertext inside ONE action (`sandbox_node.sendSecretFile`), and from here to the
 * owner's screen through ONE procedure, `revealSentSecret`. It is never in the model's context, a message, a log line, an event or a
 * job. The chat, and so every reader of it, export and snapshot, holds the label and an id; an id is worth nothing to anyone but
 * the chat's owner in their own sign-in.
 *
 * The person can read it as often as they like for 24 hours, or delete it before. Both drop the ciphertext; the row stays until the
 * sweep, so the card can say what became of it.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/internal";
import { requireOwnedThread, requireOwnedThreadIgnoringLock } from "../agent/thread-read-access";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { signInStanding } from "../auth/lib/sign-in-standing";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { decryptKey } from "../lib/encryption";
import { patchRow } from "../lib/patch";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { MAX_LENGTH } from "../lib/validators";
import { SENT_SECRET_GONE, SENT_SECRET_LABEL_MAX, SENT_SECRET_NOTE_MAX, SENT_SECRET_TTL_MS, SENT_SECRETS_MAX } from "./tools/send-secret-constants";

/** Rows removed per sweep; a backlog drains over the next passes. */
const SWEEP_BATCH = 200;

const vId = v.id("sentSecrets");

const isReadable = (row: Doc<"sentSecrets">, now: number): boolean => row.encryptedValue !== undefined && row.expiresAt > now;

/**
 * The caller's own secret in their own chat. One answer for a missing id, someone else's and another chat's, so an id says nothing.
 * A locked chat needs its unlock proof, as for everything else in it.
 */
const ownSecret = async (
    ctx: Pick<QueryCtx, "db">,
    { id, threadId, unlockProof, userId }: { id: Id<"sentSecrets">; threadId: Id<"threads">; unlockProof?: string; userId: string },
): Promise<Doc<"sentSecrets"> | null> => {
    await requireOwnedThread(ctx, threadId, userId, unlockProof);

    const row = await ctx.db.get("sentSecrets", id);

    return row && row.userId === userId && row.threadId === threadId ? row : null;
};

const target = {
    id: vId,
    threadId: v.id("threads"),
    unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
};

const gone = (): LunoraError => new LunoraError("NOT_FOUND", "This secret is no longer available", { data: { code: SENT_SECRET_GONE } });

const notOwnSignIn = (what: "delete" | "read"): LunoraError =>
    new LunoraError(
        "FORBIDDEN",
        `A secret can only be ${what === "read" ? "read" : "deleted"} from your own sign-in, not while impersonating or from an extension`,
    );

/** What the send of a tool call comes to before its file is read: the receipt of an earlier delivery of the same call, or who refuses it. */
export const findSentSecret = internalQuery
    .input({ threadId: v.id("threads"), toolCallId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.object({ expiresAt: v.number(), id: vId, status: v.literal("sent") }),
            v.object({ status: v.literal("none") }),
            v.object({ status: v.literal("not_owner") }),
        ),
    )
    .query(async ({ args: { threadId, toolCallId, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);

        if (thread?.userId !== userId || thread.deleted) {
            return { status: "not_owner" as const };
        }

        const row = await ctx.db
            .query("sentSecrets")
            .withIndex("by_userId_threadId_toolCallId", (q) => q.eq("userId", userId).eq("threadId", threadId).eq("toolCallId", toolCallId))
            .first();

        return row ? { expiresAt: row.expiresAt, id: row._id, status: "sent" as const } : { status: "none" as const };
    });

/** Keeps a value the action already encrypted. The same tool call twice is one secret: a redelivered step answers with the first. */
export const storeSentSecret = internalMutation
    .input({
        encryptedValue: v.sensitive(v.string()),
        label: v.string().max(SENT_SECRET_LABEL_MAX),
        note: v.optional(v.string().max(SENT_SECRET_NOTE_MAX)),
        threadId: v.id("threads"),
        toolCallId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.union(v.object({ expiresAt: v.number(), id: vId, status: v.literal("sent") }), v.object({ status: v.literal("too_many") })))
    .mutation(async ({ args: { encryptedValue, label, note, threadId, toolCallId, userId }, ctx }) => {
        // Without the passcode: a chat locked while its reply runs still gets what the reply made, behind the lock.
        await requireOwnedThreadIgnoringLock(ctx, threadId, userId);

        const first = await ctx.db
            .query("sentSecrets")
            .withIndex("by_userId_threadId_toolCallId", (q) => q.eq("userId", userId).eq("threadId", threadId).eq("toolCallId", toolCallId))
            .first();

        if (first) {
            return { expiresAt: first.expiresAt, id: first._id, status: "sent" as const };
        }

        const waiting = await ctx.db
            .query("sentSecrets")
            .withIndex("by_userId_threadId_toolCallId", (q) => q.eq("userId", userId))
            .take(SENT_SECRETS_MAX * 2);

        if (waiting.filter((row) => isReadable(row, ctx.now)).length >= SENT_SECRETS_MAX) {
            return { status: "too_many" as const };
        }

        const expiresAt = ctx.now + SENT_SECRET_TTL_MS;
        const id = await ctx.db.insert("sentSecrets", {
            createdAt: ctx.now,
            encryptedValue,
            expiresAt,
            label,
            ...(note !== undefined && { note }),
            threadId,
            toolCallId,
            userId,
        });

        // The value waits on this shard, so housekeeping must visit it to drop it on time.
        await noteShardActivity(ctx, userId);

        return { expiresAt, id, status: "sent" as const };
    });

/** What the card shows: whether the value can still be read, and since when it was. `null` for anyone who is not the chat's owner. */
export const getSentSecret = authQuery
    .input(target)
    .output(
        v.union(
            v.object({
                expiresAt: v.number(),
                revealedAt: v.optional(v.number()),
                status: v.union(v.literal("deleted"), v.literal("expired"), v.literal("ready")),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { id, threadId, unlockProof }, ctx }) => {
        const row = await ownSecret(ctx, { id, threadId, unlockProof, userId: ctx.user.userId });

        if (!row) {
            return null;
        }

        const { expiresAt, revealedAt } = row;
        let status: "deleted" | "expired" | "ready" = "ready";

        if (!isReadable(row, ctx.now)) {
            status = expiresAt <= ctx.now ? "expired" : "deleted";
        }

        return { expiresAt, ...(revealedAt !== undefined && { revealedAt }), status };
    });

/**
 * The ciphertext, for `revealSentSecret` alone, to the owner in their own sign-in: an admin acting as them and an extension's grant
 * are refused, as they are for giving a secret (`answerSecretRequest`). The sign-in is read from the primary.
 */
export const openSentSecret = internalMutation
    .input({ ...target, signInId: v.optional(v.string().max(MAX_LENGTH.id)), userId: v.string().max(MAX_LENGTH.id), viaGrant: v.boolean() })
    .output(v.object({ encryptedValue: v.sensitive(v.string()) }))
    .mutation(async ({ args: { id, signInId, threadId, unlockProof, userId, viaGrant }, ctx }) => {
        const session = signInId === undefined ? null : await ctx.db.session.findFirst({ consistency: "primary", where: { _id: signInId as Id<"session"> } });

        if (signInStanding(session, { now: ctx.now, userId, viaGrant }) !== "own") {
            throw notOwnSignIn("read");
        }

        const row = await ownSecret(ctx, { id, threadId, unlockProof, userId });

        if (!row || row.encryptedValue === undefined || !isReadable(row, ctx.now)) {
            throw gone();
        }

        if (row.revealedAt === undefined) {
            await patchRow(ctx.db, "sentSecrets", row, { revealedAt: ctx.now });
        }

        // That it was read, never what it is.
        ctx.log.event("chat.reveal_sent_secret", { first: row.revealedAt === undefined });

        return { encryptedValue: row.encryptedValue };
    });

/**
 * The value. An ACTION, and it must stay one: the runtime keeps a client mutation's result, in the clear, for a day or longer
 * (`__idempotency.result_json`, so a resent call gets its answer again), whatever `v.sensitive` says of it. It does so for
 * any call that carries a mutation id (`x-lunora-mutation-id`), which the client puts on mutations and never on actions, so only a request
 * the owner makes by hand could leave a copy, on their own shard. What passes between the two here is ciphertext.
 */
export const revealSentSecret = authAction
    .use(rateLimit("chat/update"))
    .input(target)
    .output(v.object({ value: v.sensitive(v.string()) }))
    .action(async ({ args, ctx }) => {
        // The impersonation flag of the request itself, beside the session row `openSentSecret` reads.
        if (ctx.user.impersonatedBy) {
            throw notOwnSignIn("read");
        }

        const identity = await ctx.auth.getIdentity().catch(() => null);
        const signInId = requestSignIn(identity);
        const { encryptedValue } = await ctx.runMutation(internal.chat.sent_secrets.openSentSecret, {
            ...args,
            ...(signInId !== undefined && { signInId }),
            userId: ctx.user.userId,
            viaGrant: requestSignInIsGrant(identity),
        });

        return {
            value: await decryptKey(encryptedValue, "sent-secrets").catch(() => {
                throw gone();
            }),
        };
    });

/** Drops the value at once. Deleting twice, or one that has expired, is no error: it is gone either way. */
export const deleteSentSecret = authMutation
    .use(rateLimit("chat/update"))
    .input(target)
    .output(v.null())
    .mutation(async ({ args: { id, threadId, unlockProof }, ctx }) => {
        if (await callerSessionNotOwn(ctx)) {
            throw notOwnSignIn("delete");
        }

        const row = await ownSecret(ctx, { id, threadId, unlockProof, userId: ctx.user.userId });

        if (row?.encryptedValue !== undefined) {
            await patchRow(ctx.db, "sentSecrets", row, { encryptedValue: undefined });
        }

        return null;
    });

/** Housekeeping sweep (`shardSweeps()`): drops the rows past their 24 hours. */
export const sweepSentSecrets = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const due = await ctx.db
            .query("sentSecrets")
            .withIndex("by_expiresAt", (q) => q.lte("expiresAt", ctx.now))
            .take(SWEEP_BATCH);

        await Promise.all(due.map(async (row) => await ctx.db.delete("sentSecrets", row._id)));

        return null;
    });
