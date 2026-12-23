/**
 * The lead waiting for its sub-agents (`chat/tools/wait-for-sub-agents.ts`).
 *
 * A result the wait returns reaches the lead through the tool's saved result, so it must not be posted as a
 * message too. It is taken over only by the write that stores that result ({@link takeWaitedResults}): a wait
 * whose worker dies, or whose step is never saved, leaves the run to be posted as usual. Until then the post
 * waits, as every post does while the lead's reply streams (`postRunResult`).
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { patchById } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isActiveSubAgentStatus, postsBack, WAIT_FOR_SUB_AGENTS_MAX_RUNS, WAIT_FOR_SUB_AGENTS_TOOL_NAME } from "./logic";

export const readWaitedRuns = internalQuery
    .input({
        parentThreadId: v.string().max(MAX_LENGTH.id),
        runIds: v.array(v.string().max(MAX_LENGTH.id)).check((ids) => ids.length <= WAIT_FOR_SUB_AGENTS_MAX_RUNS, { message: "Too many run ids" }),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.array(
            v.object({
                error: v.optional(v.string()),
                result: v.optional(v.string()),
                runId: v.string(),
                status: v.union(
                    v.literal("queued"),
                    v.literal("running"),
                    v.literal("awaiting"),
                    v.literal("succeeded"),
                    v.literal("failed"),
                    v.literal("cancelled"),
                    v.literal("locked"),
                    v.literal("unknown"),
                ),
            }),
        ),
    )
    .query(async ({ args, ctx }) =>
        Promise.all(
            args.runIds.map(async (runId) => {
                const run = await ctx.db.get("subAgentRuns", runId as Id<"subAgentRuns">);

                // Only what this thread delegated, for its owner: an id is the model's word.
                if (!run || run.parentThreadId !== args.parentThreadId || run.userId !== args.userId) {
                    return { runId, status: "unknown" as const };
                }

                if (isActiveSubAgentStatus(run.status)) {
                    return { runId, status: run.status };
                }

                const child = run.childThreadId === undefined ? null : await ctx.db.get("threads", run.childThreadId as Id<"threads">);

                // A locked thread's words go to no model.
                if (child && isThreadLocked(child)) {
                    return { runId, status: "locked" as const };
                }

                return {
                    runId,
                    status: run.status,
                    ...(run.result !== undefined && { result: run.result }),
                    ...(run.error !== undefined && { error: run.error }),
                };
            }),
        ),
    );

interface SavedEntry {
    message: { content?: unknown; role?: string };
    status?: string;
}

/** The run ids a saved wait result handed to the lead. */
const handedOverRunIds = (entries: ReadonlyArray<SavedEntry>): string[] =>
    entries.flatMap(({ message, status }) => {
        if (status === "failed" || message.role !== "tool" || !Array.isArray(message.content)) {
            return [];
        }

        return (message.content as { output?: { type?: string; value?: unknown }; toolName?: string; type?: string }[]).flatMap((part) => {
            if (part.type !== "tool-result" || part.toolName !== WAIT_FOR_SUB_AGENTS_TOOL_NAME || part.output?.type !== "json") {
                return [];
            }

            const runs = (part.output.value as { runs?: unknown } | null)?.runs;

            return Array.isArray(runs)
                ? (runs as { handedOver?: unknown; runId?: unknown }[]).flatMap((run) =>
                      run.handedOver === true && typeof run.runId === "string" ? [run.runId] : [],
                  )
                : [];
        });
    });

/** In the write that stores a step's rows: the results its wait calls returned are not posted as messages. */
export const takeWaitedResults = async (ctx: MutationCtx, threadId: string, entries: ReadonlyArray<SavedEntry>): Promise<void> => {
    for (const runId of handedOverRunIds(entries)) {
        const run = await ctx.db.get("subAgentRuns", runId as Id<"subAgentRuns">);

        if (run && run.parentThreadId === threadId && !isActiveSubAgentStatus(run.status) && run.resultPostedAt === undefined && postsBack(run)) {
            await patchById(ctx.db, "subAgentRuns", run._id, { resultTakenAt: Date.now() });
        }
    }
};
