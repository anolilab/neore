/**
 * "Make my own copy": a person who can read a chat someone else owns (a grant, an organization share, or the public link) starts a
 * NEW chat of their own from it.
 *
 * - The copy is a frozen snapshot of the chat's ACTIVE path, read in ONE transaction on the owner's shard, so a later message in the
 *   original never appears and the original is not touched.
 * - It holds text turns only (`lib/shared-chat-copy.ts`): what a reader of the public share page may see, whichever way the chat was
 *   shared with them. No owner id, system prompt, tool call or output, or file; a file becomes a placeholder line.
 * - The new chat is the caller's: their user id, their personal space (no project, organization or team of the sharer), none of the
 *   sharer's settings, and no `threadRelationships` row (that link means "the server copied these rows from the caller's own chat").
 * - Who may call: the caller must be SIGNED IN (a guest account counts; a visitor of the public page with no session is asked to sign
 *   in first). Access is decided by `resolveThreadReadAccess` on the owner's shard, so a locked, deleted, temporary or host-run chat,
 *   and a caller with no read access, are refused alike. The public page names the chat by its token, a grantee or organization member
 *   by its id. The owner copies with "Create branch" instead.
 * - Credits are not charged: nothing here runs a model.
 * - A double click returns the first copy while its claim lives (`COPY_CLAIM_TTL_MS`); a later click is a deliberate second copy.
 *
 * The caller's rows live on their own shard and the source on the owner's, so the action crosses explicitly with `callOnShard` on
 * both sides, whichever shard the request itself landed on (a call naming a thread id is routed to the owner's shard by the client).
 * The test harness is one database for every shard and cannot show that.
 */
import { isCustomModelId } from "@neore/ai/models";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { approxRowBytes } from "../admin/shard-footprint-logic";
import { isHostRunThread } from "../acp/lib/host-thread";
import type { ByteMeter } from "../agent/branch-rows";
import { FORK_READ_BYTES, isPathTooLong, LEAF_DESCENT_MAX_STEPS, pathPageBefore, resolveLeafRowBounded, walkPath } from "../agent/branch-rows";
import { getMaxMessage } from "../agent/messages";
import { insertMessageRow, insertThread } from "../agent/table-writes";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { asTitle } from "../agent/thread-title";
import { toUIMessages } from "../agent/ui-messages";
import type { MessageDoc } from "../agent/validators";
import { claimRow, putClaimResult, releaseClaim } from "../lib/claim-once";
import { callOnShard } from "../lib/cross-shard";
import { authAction, rateLimit } from "../lib/crpc";
import { withNotTypedMarks } from "../lib/not-typed-text";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { guestTextPart } from "./lib/attached-text";
import { toPublicThreadMessages } from "./lib/public-thread";
import type { CopyRefusalReason } from "./lib/shared-chat-copy-codes";
import { COPY_REFUSAL_CODES } from "./lib/shared-chat-copy-codes";
import { COPY_MAX_BYTES, COPY_MAX_ROWS, copyBytes, copyTurnsOf, withFilesAsPlaceholders } from "./lib/shared-chat-copy";

const COPY_CLAIM_SCOPE = "shared-chat-copy";

/** A second click on the same chat within this long returns the first copy. */
export const COPY_CLAIM_TTL_MS = 60 * 1000;

const vCopyTurn = v.object({
    createdAt: v.number(),
    role: v.union(v.literal("assistant"), v.literal("user")),
    text: v.string(),
});

const vCopySource = v.union(
    v.object({
        language: v.optional(v.string()),
        model: v.optional(v.string()),
        ok: v.literal(true),
        threadId: v.id("threads"),
        title: v.optional(v.string()),
        turns: v.array(vCopyTurn),
    }),
    v.object({
        ok: v.literal(false),
        reason: v.union(v.literal("empty"), v.literal("not-found"), v.literal("own"), v.literal("too-long"), v.literal("unsupported")),
    }),
);

/** The thread's active path, newest first, at most `COPY_MAX_ROWS + 1` rows and `FORK_READ_BYTES` of stored bytes; `complete` is false when either stopped it. */
const readActivePath = async (
    context: Parameters<typeof getMaxMessage>[0],
    thread: Doc<"threads">,
): Promise<{ complete: boolean; rows: Doc<"messages">[] }> => {
    const meter: ByteMeter = { limit: FORK_READ_BYTES, used: 0 };
    const limit = COPY_MAX_ROWS + 1;
    let start: Doc<"messages"> | null;

    // The displayed leaf is found under the same byte budget as the walk: a stored leaf that is gone is not answered by loading every
    // row of the thread, and a descent that spends the budget is a chat too long to copy, not a thrown transaction limit.
    try {
        start = thread.activeLeafMessageId
            ? await resolveLeafRowBounded(context, thread._id, thread.activeLeafMessageId, LEAF_DESCENT_MAX_STEPS, meter)
            : await getMaxMessage(context, thread._id);
    } catch (error) {
        if (isPathTooLong(error)) {
            return { complete: false, rows: [] };
        }

        throw error;
    }

    if (!start) {
        return { complete: true, rows: [] };
    }

    // `walkPath` charges the leaf as its first row, and the descent has already charged it: counted once.
    if (thread.activeLeafMessageId) {
        meter.used -= approxRowBytes(start);
    }

    const { next, rows } = thread.activeLeafMessageId
        ? await walkPath(context, thread._id, start, { limit, meter })
        : await pathPageBefore(context, thread._id, start, { limit, meter });

    return { complete: next === null, rows };
};

/**
 * ON THE OWNER'S SHARD. The caller's access, then the active path as text turns. Every refusal is a value, so the action words it.
 * `callerId` comes from the action's session, never from a client. A chat is named by its id, or, for the public page, its token.
 */
export const readCopySource = internalQuery
    .input({ callerId: v.string(), publicAccessToken: v.optional(v.string().max(MAX_LENGTH.short)), threadId: v.optional(v.id("threads")) })
    .output(vCopySource)
    .query(async ({ args, ctx: context }) => {
        const { publicAccessToken } = args;
        const byToken =
            args.threadId === undefined && publicAccessToken !== undefined && publicAccessToken !== ""
                ? await systemDb(context)
                      .query("threads")
                      .withIndex("by_publicAccessToken", (q) => q.eq("publicAccessToken", publicAccessToken))
                      .first()
                : null;
        const named = args.threadId ?? byToken?._id;

        if (named === undefined) {
            return { ok: false as const, reason: "not-found" as const };
        }

        // From the primary: this read authorises a write into the caller's account, so a grant the owner has removed must not be seen
        // from a replica that still holds it.
        const access = await resolveThreadReadAccess(context, named, args.callerId, undefined, { primary: true });

        // Not found, a locked chat (owner only), and a chat that is no longer shared: one answer, no oracle.
        if (access === null || access.kind === "locked") {
            return { ok: false as const, reason: "not-found" as const };
        }

        if (access.kind === "full" && access.via === "owner") {
            return { ok: false as const, reason: "own" as const };
        }

        // A public chat is `redacted` for a stranger; a grant or an organization share is `full`. Both are read access here: the copy
        // is text only, which is within what the public page shows.
        // The stored row, not an organization reader's projection (which leaves `runner` out): admitted by the decision above.
        const raw = await context.db.get("threads", named);

        if (!raw || raw.deleted === true || raw.deletingAt !== undefined || raw.isTemporary === true) {
            return { ok: false as const, reason: "not-found" as const };
        }

        // A host thread stays between its owner and their computer; an image or video chat holds no text to carry.
        if (isHostRunThread(raw) || (raw.mode !== undefined && raw.mode !== "text") || raw.groupChat !== undefined) {
            return { ok: false as const, reason: "unsupported" as const };
        }

        // One read, newest first, counted in stored bytes as well as rows (tool output is read whole though the copy keeps none of it):
        // a chat past either cap is refused, never cut and never left to the transaction's own limit. A branched chat copies the path
        // its owner is looking at.
        const { complete, rows } = await readActivePath(context, raw);

        if (!complete || rows.length > COPY_MAX_ROWS) {
            return { ok: false as const, reason: "too-long" as const };
        }

        const turns = copyTurnsOf(
            toPublicThreadMessages(withFilesAsPlaceholders(toUIMessages(rows.filter((row) => row.status === "success") as unknown as MessageDoc[]))),
        );

        if (turns.length === 0) {
            return { ok: false as const, reason: "empty" as const };
        }

        if (copyBytes(turns) > COPY_MAX_BYTES) {
            return { ok: false as const, reason: "too-long" as const };
        }

        return {
            ok: true as const,
            // The language is the owner's setting, outside what the public page shows: only a reader the chat was shared with gets it.
            ...(access.kind === "full" && raw.language !== undefined && { language: raw.language }),
            // The sharer's own endpoint is theirs: the copy runs on the caller's default instead.
            ...(raw.model !== undefined && !isCustomModelId(raw.model) && { model: raw.model }),
            threadId: raw._id,
            // An imported chat can store a title past what `saveCopy` takes: cut on code points, never through a surrogate pair.
            ...(raw.title && { title: asTitle(raw.title) }),
            turns,
        };
    });

/**
 * ON THE CALLER'S SHARD. The new chat and its rows, with the claim that makes a double click one copy: the claim, the chat and the
 * recorded id commit in one transaction, so a click that finds the claim finds the chat too.
 */
export const saveCopy = internalMutation
    .input({
        language: v.optional(v.string().max(MAX_LENGTH.short)),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        sourceThreadId: v.id("threads"),
        title: v.optional(v.string().max(MAX_LENGTH.long)),
        turns: v.array(vCopyTurn),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ reused: v.boolean(), threadId: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const key = `${args.userId}:${args.sourceThreadId}`;
        const held = await claimRow(context, COPY_CLAIM_SCOPE, key);

        if (held?.result !== undefined) {
            const earlier = await context.db.get("threads", held.result as Id<"threads">);

            if (earlier && earlier.deleted !== true && earlier.deletingAt === undefined && earlier.userId === args.userId) {
                return { reused: true, threadId: held.result };
            }
        }

        // No live claim holds a copy, or the first copy went to the trash inside the window: this click makes a fresh one. The claim
        // is written with its result once the chat exists, in this same transaction, so no half-made copy is ever visible.
        await releaseClaim(context, COPY_CLAIM_SCOPE, key);

        const { now } = context;
        const threadId = await insertThread(context.db, {
            createdAt: now,
            ...(args.language !== undefined && { language: args.language }),
            mode: "text",
            ...(args.model !== undefined && { model: args.model }),
            status: "active",
            title: args.title ?? "",
            updatedAt: now,
            userId: args.userId,
        });

        let order = 0;
        let stepOrder = 0;

        for (const turn of args.turns) {
            if (turn.role === "user") {
                order += 1;
                stepOrder = 0;
            } else {
                stepOrder += 1;
            }

            // Words the caller did not type, though they sit in a row of their own chat: marked as another person's (no typed text,
            // never mined for memory, untrusted for the low-risk check and follow-ups: `guestTextPart`, `lib/not-typed-text.ts`).
            await insertMessageRow(context.db, {
                createdAt: turn.createdAt,
                message: {
                    content: turn.role === "user" ? [withNotTypedMarks(guestTextPart(turn.text, true), { draft: "collaborator" })] : turn.text,
                    role: turn.role,
                },
                order,
                status: "success",
                stepOrder,
                text: turn.text,
                threadId,
                tool: false,
                userId: args.userId,
            });
        }

        await putClaimResult(context, COPY_CLAIM_SCOPE, key, { claimedAt: now, result: threadId, ttlMs: COPY_CLAIM_TTL_MS, userId: args.userId });

        return { reused: false, threadId };
    });

/** English words for each refusal, for a client that does not translate them (the CLI, a log). */
const REFUSAL_MESSAGES: Record<CopyRefusalReason, string> = {
    empty: "This chat has no messages to copy.",
    "not-found": "This chat is not available to you.",
    own: "This is your own chat. Use Create branch to copy it.",
    "too-long": "This chat is too long to copy.",
    unsupported: "This kind of chat cannot be copied.",
};

const refuse = (reason: CopyRefusalReason): never => {
    throw new LunoraError(reason === "not-found" ? "NOT_FOUND" : "BAD_REQUEST", REFUSAL_MESSAGES[reason], { data: { code: COPY_REFUSAL_CODES[reason] } });
};

export const copySharedChat = authAction
    .use(rateLimit("chat/create"))
    .input({ publicAccessToken: v.optional(v.string().max(MAX_LENGTH.short)), threadId: v.optional(v.id("threads")) })
    .output(v.object({ threadId: v.string() }))
    .action(async ({ args: { publicAccessToken, threadId }, ctx: context }): Promise<{ threadId: string }> => {
        const { impersonatedBy, userId } = context.user;

        // A copy is a chat in the person's own account: an admin acting as them starts none.
        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A chat cannot be copied while impersonating");
        }

        if ((threadId === undefined) === (publicAccessToken === undefined)) {
            throw new LunoraError("BAD_REQUEST", "Name the chat by its id or by its public link, not both.");
        }

        // Who holds the chat: a grantee's or organization member's owner, else a public chat's owner. No route: not found.
        const ownerId =
            threadId === undefined
                ? await context.runQuery(internal.lib.shard_routes.getRouteOwner, { kind: "thread-public", value: publicAccessToken ?? "" })
                : ((await context.runQuery(internal.agent.sharing.getGrantOwner, { threadId, userId })) ??
                  (await context.runQuery(internal.lib.shard_routes.getRouteOwner, { kind: "thread-share", value: threadId })));

        if (!ownerId) {
            return refuse("not-found");
        }

        if (ownerId === userId) {
            return refuse("own");
        }

        const source = await callOnShard(
            internal.chat.copy_shared_chat.readCopySource,
            { callerId: userId, publicAccessToken, threadId },
            { shardKey: ownerId },
        );

        if (!source.ok) {
            return refuse(source.reason);
        }

        const { language, model, title, turns } = source;
        const copy = await callOnShard(
            internal.chat.copy_shared_chat.saveCopy,
            { language, model, sourceThreadId: source.threadId, title, turns, userId },
            { shardKey: userId },
        );

        context.log.event("chat.copy_shared_chat", { reused: copy.reused, turns: turns.length, viaPublicLink: publicAccessToken !== undefined });

        return { threadId: copy.threadId };
    });
