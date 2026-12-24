/**
 * The lead waiting for its sub-agents (`chat/tools/wait-for-sub-agents.ts`).
 *
 * A result the wait returns reaches the lead through the tool's saved result, so it must not be posted as a
 * message too — but only if that reply comes to a good end. The write that stores the result records which reply
 * took it ({@link takeWaitedResults}); the run's post check then waits for the reply ({@link takingReplyOutcome})
 * and posts the result after all when it was stopped or failed. A wait whose step is never saved takes nothing.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { replyKeyOfStream } from "../chat/lib/secret-requests";
import { patchById } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { hostRunActivity } from "./host-runs";
import { isActiveSubAgentStatus, postsBack, WAIT_FOR_SUB_AGENTS_MAX_RUNS, WAIT_FOR_SUB_AGENTS_TOOL_NAME } from "./logic";
import { waitingRunNeeds } from "./pending-question";

/**
 * Whether `run` can only go on once a person acts: it waits on an approval, its computer asks them, or it is a
 * worker's message queued behind such a run.
 */
const waitsOnPerson = async (ctx: Pick<QueryCtx, "db">, run: Doc<"subAgentRuns">): Promise<boolean> => {
    if (run.status === "awaiting") {
        return true;
    }

    const holders = [run];

    if (run.status === "queued" && run.childThreadId !== undefined) {
        for (const status of ["awaiting", "running"] as const) {
            const holder = await ctx.db
                .query("subAgentRuns")
                .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", run.childThreadId!).eq("status", status))
                .first();

            if (holder?.status === "awaiting") {
                return true;
            }

            if (holder) {
                holders.push(holder);
            }
        }
    }

    for (const holder of holders) {
        if (holder.status !== "running" || holder.runner?.kind !== "host") {
            continue;
        }

        const { waitingOnPerson } = await hostRunActivity(ctx, holder, "session");

        if (waitingOnPerson) {
            return true;
        }
    }

    return false;
};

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
                /** For a run `awaiting` its owner: what it waits for. Absent for a run that waits for a person otherwise (a computer's prompt). */
                needs: v.optional(v.union(v.literal("approval"), v.literal("question"))),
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
                    if (!(await waitsOnPerson(ctx, run))) {
                        return { runId, status: run.status };
                    }

                    return { runId, status: "awaiting" as const, ...(run.status === "awaiting" && { needs: await waitingRunNeeds(ctx, run) }) };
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

/** The runs a saved wait result handed to the lead, with the reply that took them. */
const handedOverRuns = (entries: ReadonlyArray<SavedEntry>): { replyKey: string; runId: string }[] =>
    entries.flatMap(({ message, status }) => {
        if (status === "failed" || message.role !== "tool" || !Array.isArray(message.content)) {
            return [];
        }

        return (message.content as { output?: { type?: string; value?: unknown }; toolName?: string; type?: string }[]).flatMap((part) => {
            if (part.type !== "tool-result" || part.toolName !== WAIT_FOR_SUB_AGENTS_TOOL_NAME || part.output?.type !== "json") {
                return [];
            }

            const { replyKey, runs } = (part.output.value ?? {}) as { replyKey?: unknown; runs?: unknown };

            if (typeof replyKey !== "string" || !Array.isArray(runs)) {
                return [];
            }

            return (runs as { handedOver?: unknown; runId?: unknown }[]).flatMap((run) =>
                run.handedOver === true && typeof run.runId === "string" ? [{ replyKey, runId: run.runId }] : [],
            );
        });
    });

/** In the write that stores a step's rows: which reply holds the results its wait calls returned. */
export const takeWaitedResults = async (ctx: MutationCtx, threadId: string, entries: ReadonlyArray<SavedEntry>): Promise<void> => {
    for (const { replyKey, runId } of handedOverRuns(entries)) {
        const run = await ctx.db.get("subAgentRuns", runId as Id<"subAgentRuns">);

        if (run && run.parentThreadId === threadId && !isActiveSubAgentStatus(run.status) && run.resultPostedAt === undefined && postsBack(run)) {
            await patchById(ctx.db, "subAgentRuns", run._id, { resultTakenBy: replyKey });
        }
    }
};

/** Newest streams of a thread looked through for the reply that took a result; its check runs within a minute of its end. */
const REPLY_STREAMS_CHECKED = 20;

/**
 * How the reply `replyKey` stands, from its newest stream (a continuation after an approval is a stream of its own):
 * still `live`, ended well and so `kept` in the conversation with the result it read, or `lost` — stopped, failed,
 * timed out or gone.
 */
export const takingReplyOutcome = async (ctx: MutationCtx, threadId: string, replyKey: string): Promise<"kept" | "live" | "lost"> => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: REPLY_STREAMS_CHECKED, orderBy: [{ _creationTime: "desc" }], where: { threadId } });

    for (const stream of page) {
        if ((await replyKeyOfStream(ctx, { streamId: stream._id, threadId: threadId as Id<"threads"> })) !== replyKey) {
            continue;
        }

        if (stream.status === "pending" || stream.status === "streaming") {
            return "live";
        }

        return stream.status === "done" && stream.stoppedAt === undefined && !stream.runFailed ? "kept" : "lost";
    }

    return "lost";
};
