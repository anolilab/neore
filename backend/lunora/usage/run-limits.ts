/**
 * What is left for the person whose run it is, for the `checkLimits` tool (`chat/tools/check-limits.ts`). Every number comes from the
 * reader the charge itself uses, and nothing is taken. Each source is read on its own: one that fails answers `unknown`, never 0 and
 * never unlimited.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { policyOrganizationOf } from "../auth/lib/run-settings";
import { readChargedCredits } from "../auth/billing";
import type { CreditsLeft, DelegationLeft, LimitName, LimitRow } from "../chat/lib/limits-output";
import { ownNumbersRefusal } from "../chat/lib/private-chat";
import { readCodingAgentStanding, TOO_MANY_RUNS_MESSAGE } from "../coding-agents/functions";
import type { LimitState } from "../lib/limit-state";
import { readLimitState } from "../lib/limit-state";
import { logger } from "../lib/logger";
import { RATE_LIMIT_CONFIGS, type RateLimitKey } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { dispatchesInLastHour, readDelegationRoom } from "../sub-agents/functions";
import { loadTaskAccount, roundQuotaKeys, taskAccessProblem } from "../tasks/account";

const limitsLogger = logger.scope("run-limits");

/** A failed read is `null`, which every caller below tells as `unknown`. */
const attempt = async <T>(source: string, read: () => Promise<T>): Promise<T | null> => {
    try {
        return await read();
    } catch (error) {
        limitsLogger.warn(`Could not read ${source}:`, error);

        return null;
    }
};

const rowOf = (limit: LimitName, state: LimitState | null): LimitRow =>
    state === null
        ? { limit, state: "unknown" }
        : {
              cap: state.limit,
              left: state.left,
              limit,
              ...(state.resetsAt !== undefined && { resetsAt: state.resetsAt }),
              state: state.left >= 1 ? "available" : "used_up",
              used: state.limit - state.left,
          };

const vLimitRowFields = {
    cap: v.optional(v.number()),
    left: v.optional(v.number()),
    limit: v.union(
        v.literal("backgroundMessages"),
        v.literal("browserActions"),
        v.literal("deepResearch"),
        v.literal("images"),
        v.literal("messages"),
        v.literal("music"),
        v.literal("sandboxRuns"),
        v.literal("taskRuns"),
        v.literal("videos"),
        v.literal("workerMessages"),
    ),
    resetsAt: v.optional(v.number()),
    state: v.union(v.literal("available"), v.literal("not_allowed"), v.literal("unknown"), v.literal("unlimited"), v.literal("used_up")),
    used: v.optional(v.number()),
};

const vDelegationFields = {
    canStartNow: v.optional(v.number()),
    reason: v.optional(v.string()),
    running: v.optional(v.number()),
    state: v.union(v.literal("available"), v.literal("refused"), v.literal("unknown")),
};

/** `keys` is what each limit is charged to; one that is not a limit of the table is `unknown`, as a failed read. */
const readKeyed = async (ctx: QueryCtx, userId: string, keys: ReadonlyArray<{ key: string; limit: LimitName }>): Promise<LimitRow[]> =>
    await Promise.all(
        keys.map(async ({ key, limit }) =>
            rowOf(
                limit,
                Object.hasOwn(RATE_LIMIT_CONFIGS, key) ? await attempt(key, async () => await readLimitState(ctx, key as RateLimitKey, userId)) : null,
            ),
        ),
    );

/** What background work spends: rounds, and the daily messages they are charged to when those are another count than `messagesKey`. */
const readBackgroundRows = async (ctx: QueryCtx, userId: string, messagesKey: string | undefined): Promise<LimitRow[]> => {
    const account = await attempt("the task account", async () => {
        return { found: await loadTaskAccount(ctx, userId) };
    });

    if (account === null) {
        return [{ limit: "taskRuns", state: "unknown" }];
    }

    if (account.found === null || taskAccessProblem(account.found) !== undefined) {
        return [{ limit: "taskRuns", state: "not_allowed" }];
    }

    const keys = roundQuotaKeys(account.found);

    return keys.length === 0
        ? [{ limit: "taskRuns", state: "unlimited" }]
        : await readKeyed(
              ctx,
              userId,
              keys
                  .filter((key) => key !== messagesKey)
                  .map((key) => {
                      return { key, limit: key.startsWith("tasks/") ? ("taskRuns" as const) : ("backgroundMessages" as const) };
                  }),
          );
};

/** On the person's OWN shard, where these limits are kept: the daily limits named by `keys`, and what background work is charged. */
export const readAccountLimits = internalQuery
    .input({
        keys: v.array(v.object({ key: v.string(), limit: v.union(v.literal("images"), v.literal("messages")) })),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.array(v.object({ ...vLimitRowFields })))
    .query(async ({ args: { keys, userId }, ctx }) => [
        ...(await readKeyed(ctx, userId, keys)),
        ...(await readBackgroundRows(ctx, userId, keys.find(({ limit }) => limit === "messages")?.key)),
    ]);

const readSubAgents = async (
    ctx: QueryCtx,
    args: { chainSource?: string; organizationId?: string; threadId: string; userId: string },
): Promise<DelegationLeft> => {
    const { threadId, ...rest } = args;
    const read = await attempt("the room for sub-agents", async () => await readDelegationRoom(ctx, { ...rest, parentThreadId: threadId }));

    if (read === null) {
        return { state: "unknown" };
    }

    return {
        canStartNow: read.canStart,
        ...(read.refusal !== undefined && { reason: read.refusal }),
        ...(read.active !== undefined && { running: read.active }),
        state: read.canStart >= 1 ? "available" : "refused",
    };
};

const readCodingAgents = async (ctx: QueryCtx, args: { threadId: string; userId: string }): Promise<DelegationLeft> => {
    const read = await attempt("the coding agent limit", async () => {
        const standing = await readCodingAgentStanding(ctx, args);

        return "problem" in standing ? standing : await readLimitState(ctx, standing.limitKey, args.userId);
    });

    if (read === null) {
        return { state: "unknown" };
    }

    if ("problem" in read) {
        return { canStartNow: 0, reason: read.problem, state: "refused" };
    }

    // One run at a time, whatever the hour still allows.
    return read.left >= 1 ? { canStartNow: 1, state: "available" } : { canStartNow: 0, reason: TOO_MANY_RUNS_MESSAGE, state: "refused" };
};

/** The person's own balance in the organization the chat belongs to, while they are its member; nobody else's and no total. */
const readCredits = async (ctx: QueryCtx, organizationId: string | null, userId: string): Promise<CreditsLeft> => {
    if (organizationId === null) {
        return { state: "not_charged" };
    }

    const read = await attempt("the credits", async () => {
        const member = await getMemberByOrganizationAndUser(ctx, organizationId, userId);

        return { credits: member ? await readChargedCredits(ctx, organizationId, userId) : null };
    });

    if (read === null) {
        return { state: "unknown" };
    }

    if (read.credits === null) {
        return { state: "not_charged" };
    }

    const { limit, resetsAt, used } = read.credits;
    const left = Math.max(0, limit - used);

    return { cap: limit, left, ...(resetsAt !== undefined && { resetsAt }), state: left > 0 ? "available" : "used_up", used };
};

/** The hourly cap the owner set on messages to this conversation's workers (`threads.workerPolicy`), when they set one. */
const readWorkerMessages = async (ctx: QueryCtx, thread: Doc<"threads"> | null, userId: string): Promise<LimitRow[]> => {
    const cap = thread?.userId === userId ? thread.workerPolicy?.maxDispatchesPerHour : undefined;

    if (thread === null || cap === undefined) {
        return [];
    }

    const used = await attempt("the worker messages", async () => await dispatchesInLastHour(ctx, userId, thread._id, ctx.now));

    return [rowOf("workerMessages", used === null ? null : { left: Math.max(0, cap - used), limit: cap })];
};

/** On the shard the RUN is on, where its tools and delegations are charged: their limits, the room to delegate, and the credits. */
export const readRunLimits = internalQuery
    .input({
        chainSource: v.optional(v.string().max(200)),
        /** The organization the run was started in, for a chat that names none. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string().max(MAX_LENGTH.id),
        toolKeys: v.array(
            v.object({ key: v.string(), limit: v.union(v.literal("browserActions"), v.literal("music"), v.literal("sandboxRuns"), v.literal("videos")) }),
        ),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            codingAgents: v.object({ ...vDelegationFields }),
            credits: v.object({
                cap: v.optional(v.number()),
                left: v.optional(v.number()),
                resetsAt: v.optional(v.number()),
                state: v.union(v.literal("available"), v.literal("not_charged"), v.literal("unknown"), v.literal("used_up")),
                used: v.optional(v.number()),
            }),
            limits: v.array(v.object({ ...vLimitRowFields })),
            /** Whether the person alone reads this chat, so their numbers may be told in it. */
            ownChat: v.boolean(),
            space: v.union(v.literal("organization"), v.literal("personal")),
            subAgents: v.object({ ...vDelegationFields }),
        }),
    )
    .query(async ({ args: { chainSource, organizationId, threadId, toolKeys, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId as Id<"threads">);
        const space = policyOrganizationOf(thread, organizationId);
        const refusal = await attempt("who reads the chat", async () => await ownNumbersRefusal(ctx, thread, userId, ctx.now).then((why) => why ?? "own"));

        return {
            codingAgents: await readCodingAgents(ctx, { threadId, userId }),
            credits: await readCredits(ctx, space, userId),
            limits: [...(await readKeyed(ctx, userId, toolKeys)), ...(await readWorkerMessages(ctx, thread, userId))],
            ownChat: refusal === "own",
            space: space === null ? ("personal" as const) : ("organization" as const),
            subAgents: await readSubAgents(ctx, {
                ...(chainSource !== undefined && { chainSource }),
                ...(organizationId !== undefined && { organizationId }),
                threadId,
                userId,
            }),
        };
    });
