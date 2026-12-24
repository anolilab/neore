/**
 * The second half of answering a paused run, shared by `respondToToolApproval`
 * (`chat/tool-permissions.ts`) and `answerAskUser` (`chat/ask-user.ts`): once
 * the snapshot is claimed (`lib/tool-approval-claim.ts`), open a fresh stream on
 * the thread, enqueue `continueAfterToolApproval` and mark the thread running.
 *
 * The continuation runs as the OWNER — the snapshot, tools, keys and thread are
 * theirs.
 */
import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchThread } from "../../agent/table-writes";
import { enqueueJob } from "../../lib/job-queue";
import { persistentTextStreaming } from "../streaming";
import type { ToolRunConfig } from "./tool-run-config";
import type { AskUserQuestionAnswer } from "../tools/ask-user-constants";
import { pauseScopeOfThread, throwPaused } from "./pause-scope";

export interface ResumeClaimedRunArgs {
    /** The user's answer for an approved `askUser` call, or the reference of a saved `requestSecret` — becomes the tool result. Never a secret value. */
    answer?: string;
    /**
     * Set by `answerAskUser`, for an answer or a dismissal. A sub-agent child's own question is what its thread waits on
     * until this answer, so the thread does not keep it as a question the owner was asked in the child's own chat.
     */
    answeredQuestion?: boolean;
    /** The files an answer carries (`lib/ask-user-files.ts`), read by the continuation as the owner. */
    answerFileIds?: string[];
    /** The answers to a multi-question `askUser` call, one per question: they become the tool result in place of `answer`. */
    answers?: AskUserQuestionAnswer[];
    approvalId: string;
    approved: boolean;
    config: ToolRunConfig;
    /** For a denied call: what the model is told instead of the default denial. */
    denyReason?: string;
    ownerId: string;
    runId: Id<"toolApprovalRuns">;
    threadId: Id<"threads">;
}

/** Returns the new stream's id, which the claimed row now records. */
export const resumeClaimedRun = async (ctx: MutationCtx, args: ResumeClaimedRunArgs): Promise<string> => {
    const { answer, answeredQuestion, answerFileIds, answers, approvalId, approved, config, denyReason, ownerId, runId, threadId } = args;

    // Answering starts a new run. Refused inside the claim's transaction, so the request stays open for later.
    const paused = await pauseScopeOfThread(ctx, threadId, config.startedBy ?? ownerId);

    if (paused !== undefined) {
        throwPaused(paused);
    }

    // A sub-agent's run leaves its wait with the claim, not when the job starts: a second answer meanwhile is refused
    // (`claimToolApproval`) rather than claimed for a continuation that would find the run already running. Loaded
    // lazily: the sub-agent module reads the claim helpers. Before the stream and the job, so a refusal
    // leaves neither behind.
    if (config.subAgentRunId !== undefined) {
        const { resumeRunForAnswer } = await import("../../sub-agents/functions");

        if (!(await resumeRunForAnswer(ctx, config.subAgentRunId, approvalId))) {
            throw new LunoraError("CONFLICT", "This sub-agent has already ended");
        }
    }

    // A sub-agent's result held while this thread waited on the request is posted now; it waits out the reply this answer
    // starts (`postRunResult`). Loaded lazily, as above.
    const { releaseHeldResults } = await import("../../sub-agents/functions");

    await releaseHeldResults(ctx, threadId);

    // The continuation is the same run to a stop by id: it keeps the number of the reply's first stream (`replyKey`, set when the
    // run first paused and carried through later pauses), so the run the caller named is not read as replaced by it.
    const streamId = await persistentTextStreaming.createStream(ctx, {
        ...(config.replyKey !== undefined && { continuesStreamId: config.replyKey }),
        messageId: approvalId,
        streamingConfig: {
            contentType: "text",
            model: config.model,
            ...(config.reasoningEffort !== undefined && { reasoningEffort: config.reasoningEffort }),
            searchMode: config.searchMode,
        },
        threadId,
        userId: ownerId,
    });

    await ctx.db.patch("toolApprovalRuns", runId, { streamId, ...(config.replyKey === undefined && { replyKey: streamId }) });

    // The answer saved its references before this stream existed, so a snapshot without a reply key left them unkeyed: key them
    // to the reply the continuation runs as, or a Stop would skip them (`discardThreadSecrets` matches on the key).
    if (config.replyKey === undefined) {
        const saved = await ctx.db
            .query("requestedSecrets")
            .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
            .collect();

        for (const row of saved) {
            if (row.approvalId === approvalId && row.replyKey === undefined) {
                await ctx.db.patch("requestedSecrets", row._id, { replyKey: streamId });
            }
        }
    }

    // On the jobs queue, like the run it resumes (`lib/job-queue.ts`); it claims its stream first.
    await enqueueJob(internal.chat.execute.continueAfterToolApproval, {
        ...(answer !== undefined && { answer }),
        ...(answers !== undefined && { answers }),
        ...(answerFileIds !== undefined && answerFileIds.length > 0 && { answerFileIds }),
        approvalId,
        approved,
        // A snapshot from before reply keys has none: the continuation's own stream names the reply, so a pause it reaches again
        // records that key (an existing key is carried through unchanged).
        config: config.replyKey === undefined ? { ...config, replyKey: streamId } : config,
        ...(denyReason !== undefined && { denyReason }),
        streamId,
        threadId,
        userId: ownerId,
    });

    // In this transaction, not scheduled: a late write would wipe the `awaitingInput` of a continuation that paused again.
    // A sub-agent's answer leaves a question the owner was asked in the child's own chat as what the thread waits on.
    // Not when the answer is to the question the child's own pause raised (`answeredQuestion`): that wait ends with its answer.
    const thread = config.subAgentRunId === undefined || answeredQuestion === true ? null : await ctx.db.get("threads", threadId);
    const keepsQuestion = thread?.awaitingInput === "question";

    await patchThread(ctx.db, threadId, { status: "running", updatedAt: ctx.now, ...(keepsQuestion && { awaitingInput: "question" as const }) });

    return streamId;
};
