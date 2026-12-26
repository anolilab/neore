/**
 * What a chat offers after its coding agent stopped on its account's usage limit (harness-switch.md, "Offered after a usage
 * limit"). Read off the saved rows alone, so it is the same after a reload, on another device, and for a turn nobody typed:
 *
 * - `switch`: the newest reply is a usage-limit stop. The user may switch; nothing does it for them, since the target bills another account.
 * - `rerun`: the user switched away from such a stop and has sent nothing since. The stopped turn's prompt, from its stored row,
 *   may be run again on the new agent. A switch across the runner made a new thread, whose source is its `continuation` parent.
 *
 * A divider from an agent to itself (a chat that went on after its app stopped, a move into a worktree) is looked through: nobody switched away.
 *
 * Owner only, as the switch itself is (`acp/switch.ts`), and nothing for a worker's chat, which refuses one.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { leafRowOf } from "../agent/agent-switch";
import { sameAgent } from "../agent/agent-switch-logic";
import { readAgentSwitch } from "../agent/agent-switch-shape";
import { extractText } from "../agent/shared";
import { requireThreadPermission, resolveThreadReadAccess } from "../agent/thread-read-access";
import { messageCarriesAppWrittenText } from "../chat/lib/attached-text";
import { authQuery } from "../lib/crpc";
import { draftFromOfMarks, notTypedMarksOfMessage } from "../lib/not-typed-text";
import { vDraftFrom } from "../lib/not-typed-text-validator";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { isHostRunThread } from "./lib/host-thread";
import { sessionOfThread } from "./lib/sessions";
import { readUsageLimit } from "./lib/usage-limit";

/** Rows of one turn read to find its prompt: the prompt is the first of them. */
const TURN_ROWS = 5;

type Row = Doc<"messages">;

export type UsageLimitOffer =
    | { agentKey: string; agentLabel: string; deviceId: string; folderId: string; kind: "switch"; resetAt?: number }
    | { draftFrom?: ReturnType<typeof draftFromOfMarks>; id: string; kind: "rerun"; text: string };

const ownThread = async (ctx: QueryCtx, threadId: Id<"threads">, userId: string): Promise<Doc<"threads"> | null> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId, userId } });

    return thread && thread.deleted !== true ? thread : null;
};

/** Dividers from an agent to itself looked through: a chat whose app stopped again before a message arrived has one for each time. */
const MAX_SELF_SWITCHES = 10;

/** `leaf`, or the row before the dividers from an agent to itself that end the path; null when none is found. */
const beforeSelfSwitches = async (ctx: QueryCtx, leaf: Row): Promise<Row | null> => {
    let row: Row | null = leaf;

    for (let looked = 0; row && looked < MAX_SELF_SWITCHES; looked += 1) {
        const divider = readAgentSwitch(row);

        if (!divider || !sameAgent(divider.from, divider.to)) {
            return row;
        }

        const before: Id<"messages"> | null = ctx.db.normalizeId("messages", divider.startMessageId);

        row = before && before !== row._id ? await ctx.db.messages.findFirst({ where: { _id: before, threadId: row.threadId } }) : null;
    }

    return null;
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

    const newest = await leafRowOf(ctx, thread);
    const leaf = newest && (await beforeSelfSwitches(ctx, newest));

    if (!leaf) {
        return null;
    }

    const divider = readAgentSwitch(leaf);

    if (!divider) {
        const limit = isHostRunThread(thread) ? readUsageLimit(leaf.providerMetadata) : undefined;
        const session = limit ? await sessionOfThread(ctx, thread._id) : null;

        return limit && session
            ? {
                  agentKey: session.agentKey,
                  agentLabel: session.agentLabel,
                  deviceId: session.deviceId as string,
                  folderId: session.folderId,
                  kind: "switch",
                  ...limit,
              }
            : null;
    }

    const stopped = await rowSwitchedFrom(ctx, leaf, divider.startMessageId, args);

    if (!stopped || !readUsageLimit(stopped.providerMetadata)) {
        return null;
    }

    const { page } = await ctx.db.messages.findMany({
        limit: TURN_ROWS,
        orderBy: [{ stepOrder: "asc" }],
        where: { order: stopped.order, threadId: stopped.threadId },
    });
    const prompt = page.find((row) => (row.message as { role?: string } | undefined)?.role === "user");
    const text = prompt?.message ? extractText(prompt.message as Parameters<typeof extractText>[0]) : "";

    if (!prompt || !text) {
        return null;
    }

    const message = prompt.message as { content?: unknown; role?: unknown };
    // A prompt the app wrote (a pull request's guide) is not typed text on its re-run either.
    const draftFrom = draftFromOfMarks(notTypedMarksOfMessage(message)) ?? (messageCarriesAppWrittenText(message) ? ("assistantText" as const) : undefined);

    // One id per stop and switch, so two tabs pressing it send one turn.
    return { id: `rerun-${prompt._id}-${leaf._id}`, kind: "rerun", text, ...(draftFrom !== undefined && { draftFrom }) };
};

const vOffer = v.union(
    v.null(),
    v.object({
        agentKey: v.string(),
        agentLabel: v.string(),
        deviceId: v.string(),
        folderId: v.string(),
        kind: v.literal("switch"),
        resetAt: v.optional(v.number()),
    }),
    v.object({
        draftFrom: v.optional(vDraftFrom),
        id: v.string(),
        kind: v.literal("rerun"),
        text: v.string(),
    }),
);

/** The offer of a chat whose coding agent hit a usage limit, or null. */
export const getUsageLimitOffer = authQuery
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(vOffer)
    .query(async ({ args, ctx }) => await usageLimitOfferHandler(ctx, { ...args, userId: ctx.user.userId }));
