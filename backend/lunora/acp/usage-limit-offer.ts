/**
 * What a chat offers after its coding agent stopped on its account's usage limit (harness-switch.md, "Offered after a usage
 * limit"). Read off the saved rows alone, so it is the same after a reload, on another device, and for a turn nobody typed:
 *
 * - `switch`: the newest reply is a usage-limit stop. The user may switch; nothing does it for them, since the target bills another account.
 *   They may ask for the chat to continue on the same agent when its limit resets (`autoContinue`, `acp/usage-limit-continue.ts`).
 * - `rerun`: the user switched away from such a stop and has sent nothing since. The stopped turn's prompt, from its stored row,
 *   may be run again on the new agent. A switch across the runner made a new thread, whose source is its `continuation` parent.
 *
 * A divider from an agent to itself (a chat that went on after its app stopped, a move into a worktree) is looked through: nobody switched away.
 *
 * Owner only, as the switch itself is (`acp/switch.ts`), and nothing for a worker's chat, which refuses one.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery, type QueryCtx } from "../_generated/server";
import { leafRowOf } from "../agent/agent-switch";
import { readAgentSwitch } from "../agent/agent-switch-shape";
import { requireThreadPermission, resolveThreadReadAccess } from "../agent/thread-read-access";
import { promptOriginOf } from "../chat/lib/attached-text";
import { authQuery } from "../lib/crpc";
import type { draftFromOfMarks } from "../lib/not-typed-text";
import { vDraftFrom } from "../lib/not-typed-text-validator";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { isHostRunThread } from "./lib/host-thread";
import { reopenableSession, sessionOfThread } from "./lib/sessions";
import { CONTINUE_STALE_MS, continuableResetAt, continueBlockOf, newestTurnRow, promptOfTurn, rerunIdOf, rerunPromptOf } from "./lib/stopped-turn";
import { readUsageLimit } from "./lib/usage-limit";
import { vLimitContinueReason, vPromptOrigin } from "./validators";

type Row = Doc<"messages">;

/** A stopped prompt to be run again by the person, under the id that makes two presses one turn. */
type Rerun = { draftFrom?: ReturnType<typeof draftFromOfMarks>; id: string; text: string };

/**
 * What the stopped chat says about continuing by itself at the reset: it can be asked for; it waits, until `expiresAt`, after which
 * no job may send it; or it will not send and why, `pending` while the wish still stands and can be taken back.
 */
type AutoContinue =
    | { at: number; expiresAt: number; state: "waiting" }
    | { pending?: true; reason: Infer<typeof vLimitContinueReason>; state: "failed" }
    | { state: "available" };

export type UsageLimitOffer =
    | {
          agentKey: string;
          agentLabel: string;
          autoContinue?: AutoContinue;
          deviceId: string;
          folderId: string;
          kind: "switch";
          /** The stopped prompt, where sending it by hand can still go through. */
          rerun?: Rerun;
          resetAt?: number;
      }
    | (Rerun & { kind: "rerun" });

const ownThread = async (ctx: QueryCtx, threadId: Id<"threads">, userId: string): Promise<Doc<"threads"> | null> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId, userId } });

    return thread && thread.deleted !== true ? thread : null;
};

/** The stopped reply a divider switched away from: the row before it, or, for a new thread's first row, its source chat's newest. */
const rowSwitchedFrom = async (
    ctx: QueryCtx,
    divider: Row,
    startMessageId: string,
    { unlockProof, userId }: { unlockProof?: string; userId: string },
): Promise<Row | null> => {
    if (startMessageId !== (divider._id as string)) {
        const id = ctx.db.normalizeId("messages", startMessageId);

        return id ? await ctx.db.messages.findFirst({ where: { _id: id, threadId: divider.threadId } }) : null;
    }

    const link = await ctx.db.threadRelationships.findFirst({ where: { branchType: "continuation", threadId: divider.threadId } });
    const source = link ? await ownThread(ctx, link.parentThreadId as Id<"threads">, userId) : null;
    // The source is another chat with its own lock: nothing of it is read without access to it.
    const access = source ? await resolveThreadReadAccess(ctx, source._id, userId, unlockProof) : null;
    const leaf = source && access?.kind === "full" ? await leafRowOf(ctx, source) : null;

    if (!leaf || leaf._creationTime <= divider._creationTime) {
        return leaf;
    }

    // The source chat moved on after the switch: what was switched away from is its newest row from before it.
    return await ctx.db.messages.findFirst({
        orderBy: [{ _creationTime: "desc" }],
        where: { _creationTime: { lte: divider._creationTime }, threadId: leaf.threadId },
    });
};

const rerunOf = async (ctx: QueryCtx, stopped: Row, afterId: string): Promise<Rerun | undefined> => {
    const prompt = await promptOfTurn(ctx, stopped);

    if (!prompt) {
        return undefined;
    }

    const { draftFrom, id, text } = prompt;

    return { id: rerunIdOf(id, afterId), text, ...(draftFrom !== undefined && { draftFrom }) };
};

/** What sent the prompt a request runs again, or null when the person typed it: it stays with the prompt on a cloud model too (`/chat/start`). */
export const rerunOrigin = internalQuery
    .input({ requestId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vPromptOrigin, v.null()))
    .query(async ({ args, ctx }) => {
        const prompt = await rerunPromptOf(ctx, args.requestId, args.userId);

        return promptOriginOf(prompt?.message as Parameters<typeof promptOriginOf>[0]) ?? null;
    });

/** Read from the chat and its session as they are now, so a wish that can no longer send is not shown as waiting. */
const autoContinueOf = async (ctx: QueryCtx, stop: { reply: Row; session: Doc<"acpSessions">; thread: Doc<"threads"> }): Promise<AutoContinue | undefined> => {
    const { reply, session, thread } = stop;
    const marker = session.limitContinue;

    if (marker?.replyId !== (reply._id as string)) {
        return (await continuableResetAt(ctx, stop)) === undefined ? undefined : { state: "available" };
    }

    const reason =
        marker.reason ?? (await continueBlockOf(ctx, session, thread)) ?? (ctx.now - marker.at > CONTINUE_STALE_MS ? ("unavailable" as const) : undefined);

    if (reason === undefined) {
        return { at: marker.at, expiresAt: marker.at + CONTINUE_STALE_MS, state: "waiting" };
    }

    return { reason, state: "failed", ...(marker.reason === undefined && { pending: true as const }) };
};

export const usageLimitOfferHandler = async (
    ctx: QueryCtx,
    args: { threadId: Id<"threads">; unlockProof?: string; userId: string },
): Promise<UsageLimitOffer | null> => {
    const thread = await ownThread(ctx, args.threadId, args.userId);

    if (!thread || (await isWorkerThread(ctx, thread._id))) {
        return null;
    }

    // Holds a locked chat to its unlock proof before any of its text is read.
    await requireThreadPermission(ctx, thread._id, args.userId, "write", args.unlockProof);

    const leaf = await newestTurnRow(ctx, thread);

    if (!leaf) {
        return null;
    }

    const divider = readAgentSwitch(leaf);

    if (!divider) {
        const limit = isHostRunThread(thread) ? readUsageLimit(leaf.providerMetadata) : undefined;
        const session = limit ? await sessionOfThread(ctx, thread._id) : null;

        if (!limit || !session) {
            return null;
        }

        const autoContinue = await autoContinueOf(ctx, { reply: leaf, session, thread });
        const sendable = autoContinue !== undefined && (session.status !== "ended" || (await reopenableSession(ctx, session)));
        const rerun = sendable ? await rerunOf(ctx, leaf, leaf._id) : undefined;

        return {
            agentKey: session.agentKey,
            agentLabel: session.agentLabel,
            deviceId: session.deviceId as string,
            folderId: session.folderId,
            kind: "switch",
            ...limit,
            ...(autoContinue && { autoContinue }),
            ...(rerun && { rerun }),
        };
    }

    const stopped = await rowSwitchedFrom(ctx, leaf, divider.startMessageId, args);

    if (!stopped || !readUsageLimit(stopped.providerMetadata)) {
        return null;
    }

    // One id per stop and switch, so two tabs pressing it send one turn.
    const rerun = await rerunOf(ctx, stopped, leaf._id);

    return rerun ? { ...rerun, kind: "rerun" } : null;
};

const vRerunFields = { draftFrom: v.optional(vDraftFrom), id: v.string(), text: v.string() };

const vOffer = v.union(
    v.null(),
    v.object({
        agentKey: v.string(),
        agentLabel: v.string(),
        autoContinue: v.optional(
            v.union(
                v.object({ state: v.literal("available") }),
                v.object({ at: v.number(), expiresAt: v.number(), state: v.literal("waiting") }),
                v.object({ pending: v.optional(v.literal(true)), reason: vLimitContinueReason, state: v.literal("failed") }),
            ),
        ),
        deviceId: v.string(),
        folderId: v.string(),
        kind: v.literal("switch"),
        rerun: v.optional(v.object(vRerunFields)),
        resetAt: v.optional(v.number()),
    }),
    v.object({ ...vRerunFields, kind: v.literal("rerun") }),
);

/** The offer of a chat whose coding agent hit a usage limit, or null. */
export const getUsageLimitOffer = authQuery
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(vOffer)
    .query(async ({ args, ctx }) => await usageLimitOfferHandler(ctx, { ...args, userId: ctx.user.userId }));
