/**
 * What a thread cost, by model, and the threads its sub-agents worked in. "Thread statistics" adds the two up: work a chat handed on is
 * paid for like its own replies, but its messages live in the sub-agents' threads.
 *
 * Both reads are the owner's alone. A thread is read a page of messages at a time, and the caller walks the pages, so a long chat with many
 * sub-agents never comes down to one large read.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { readMessageCost } from "../agent/message-cost";
import { requireOwnedThread } from "../agent/thread-read-access";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { SUB_AGENT_RUN_STATUSES } from "../sub-agents/logic";

/** Messages one page reads. */
const PAGE_ROWS = 200;

/** Runs read per status, of the thread itself and of each sub-agent. A run row holds its task and result, so the second level reads fewer. */
const RUNS_PER_STATUS = 100;
const NESTED_RUNS_PER_STATUS = 20;

/** Sub-agents whose own sub-agents are looked up, and threads listed in all. Past any of these the list says it was cut. */
const NESTED_PARENTS_MAX = 50;
const DELEGATED_THREADS_MAX = 200;

const vProof = v.optional(v.string().max(MAX_LENGTH.short));

const vModelUsage = v.object({
    /** At least one step ran on the person's own provider key. */
    byok: v.boolean(),
    costMicrodollars: v.number(),
    inputTokens: v.number(),
    /** Absent where the message does not name one. */
    model: v.optional(v.string()),
    outputTokens: v.number(),
    /** Steps that spent tokens and carry no full price: the cost is then a floor. */
    unpricedSteps: v.number(),
});

/** A page of a thread's messages, summed by model. `cursor` is absent once the thread is read to its end. */
export const getThreadModelUsage = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.document)), threadId: v.id("threads"), unlockProof: vProof })
    .output(v.object({ cursor: v.optional(v.string()), models: v.array(vModelUsage) }))
    .query(async ({ args, ctx }) => {
        const thread = await requireOwnedThread(ctx, args.threadId, ctx.user.userId, args.unlockProof);

        if (thread.deleted === true) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const { continueCursor, isDone, page } = await ctx.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", args.threadId))
            .paginate({ cursor: args.cursor ?? null, numItems: PAGE_ROWS });
        const models = new Map<
            string | undefined,
            { byok: boolean; costMicrodollars: number; inputTokens: number; outputTokens: number; unpricedSteps: number }
        >();

        for (const row of page) {
            const cost = readMessageCost(row.providerMetadata);
            const inputTokens = row.usage?.promptTokens ?? 0;
            const outputTokens = row.usage?.completionTokens ?? 0;
            const hasTokens = inputTokens > 0 || outputTokens > 0;

            // A prompt, a tool's answer, a divider: nothing was spent on it.
            if (cost === undefined && !hasTokens) {
                continue;
            }

            const model = row.model ?? undefined;
            const total = models.get(model) ?? { byok: false, costMicrodollars: 0, inputTokens: 0, outputTokens: 0, unpricedSteps: 0 };

            total.byok ||= cost?.byok === true;
            total.costMicrodollars += cost?.microdollars ?? 0;
            total.inputTokens += inputTokens;
            total.outputTokens += outputTokens;
            total.unpricedSteps += cost?.pricingAvailable === true ? 0 : 1;
            models.set(model, total);
        }

        return {
            ...(!isDone && continueCursor !== null && { cursor: continueCursor }),
            models: [...models].map(([model, total]) => {
                return { ...total, ...(model !== undefined && { model }) };
            }),
        };
    });

/** The threads the runs of `parentThreadId` worked in: one for a one-shot sub-agent, one shared by all messages to a worker. */
const childThreadsOf = async (
    ctx: Pick<QueryCtx, "db">,
    parentThreadId: string,
    userId: string,
    perStatus: number,
): Promise<{ cut: boolean; ids: string[] }> => {
    const runs = await Promise.all(
        SUB_AGENT_RUN_STATUSES.map(
            async (status) =>
                await ctx.db
                    .query("subAgentRuns")
                    .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parentThreadId).eq("status", status))
                    .order("desc")
                    .take(perStatus),
        ),
    );
    const ids = runs.flat().flatMap((run) => (run.userId === userId && run.childThreadId !== undefined ? [run.childThreadId] : []));

    return { cut: runs.some((found) => found.length === perStatus), ids: [...new Set(ids)] };
};

/**
 * The threads the sub-agents of a thread worked in, and those their own sub-agents did (the depth is capped at two). `unread` counts the
 * ones whose cost cannot be read here: locked, deleted, or run on a paired computer, where the agent's own account pays.
 */
export const listDelegatedThreads = authQuery
    .input({ threadId: v.id("threads"), unlockProof: vProof })
    .output(v.object({ threads: v.array(v.id("threads")), truncated: v.boolean(), unread: v.number() }))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const lead = await requireOwnedThread(ctx, args.threadId, userId, args.unlockProof);

        if (lead.deleted === true) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const isReadable = (thread: Doc<"threads"> | null): boolean =>
            thread !== null && thread.userId === userId && thread.deleted !== true && !isThreadLocked(thread) && thread.runner !== "host";
        const seen = new Set<string>([args.threadId]);
        const threads: Id<"threads">[] = [];
        let truncated = false;
        let unread = 0;
        let parents: string[] = [args.threadId];

        for (let depth = 0; depth < 2 && parents.length > 0; depth += 1) {
            const perStatus = depth === 0 ? RUNS_PER_STATUS : NESTED_RUNS_PER_STATUS;
            const asked = parents.slice(0, NESTED_PARENTS_MAX);
            const found = await Promise.all(asked.map(async (parent) => await childThreadsOf(ctx, parent, userId, perStatus)));

            truncated ||= asked.length < parents.length || found.some(({ cut }) => cut);

            const fresh: string[] = [];

            const children = new Set(found.flatMap(({ ids }) => ids));

            for (const id of children) {
                if (!seen.has(id)) {
                    fresh.push(id);
                }
            }

            const room = DELEGATED_THREADS_MAX - seen.size + 1;

            truncated ||= fresh.length > room;
            parents = [];

            const listed = fresh.slice(0, Math.max(0, room));

            for (const id of listed) {
                seen.add(id);

                if (isReadable(await ctx.db.get("threads", id as Id<"threads">))) {
                    threads.push(id as Id<"threads">);
                    parents.push(id);
                } else {
                    unread += 1;
                }
            }
        }

        return { threads, truncated, unread };
    });
