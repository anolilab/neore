/**
 * Compacts the thread a recurring task keeps (`runDestination: "continue_thread"`), right after a run and while the provider's prompt cache
 * still holds it. `warm-compaction-logic.ts` says when that pays and what is sent; the compaction it stores is the one `/compact` makes
 * (`agent/thread-compaction.ts`): no message changes, and the summary is erased, exported and tainted like any other.
 *
 * It runs only for a person who asked for either kind of condensing: summaries of long chats (`threadSummariesEnabled`, as their
 * organization's policy sets it), or auto-compact, whose threshold the context must then have passed. A compaction the first one asked
 * for is erased when that setting goes off (`bySetting`), as the idle summaries are.
 *
 * {@link claimWarmCompaction} decides, claims the cut and charges the call, in one transaction: a second delivery finds the claim. The
 * round is over by then, so nothing here can fail it.
 */
import { cachesWholeRequest, MODEL_LOOKUP } from "@neore/ai/models";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { planCompaction } from "../agent/thread-compaction";
import { compactThresholdTokens, THREAD_FOLD_CLAIM_SCOPE, THREAD_FOLD_CLAIM_TTL_MS } from "../agent/thread-compaction-logic";
import { assertClaimHeld, withRequestBudget } from "../agent/model-request-deadline";
import { ownedBy, preparedValidator, summariesOptedIn, type OwnedThread } from "../agent/thread-summaries";
import { clampSummary } from "../agent/thread-summary-logic";
import { getModelContextWindow } from "../chat/lib/auto-continue";
import { backupFilterRejection } from "../chat/lib/backup-model";
import type { HeadlessRunResult } from "../chat/lib/headless-run";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { threadPolicySpace } from "../chat/lib/policy-space";
import { readSensitiveTermMask } from "../chat/lib/sensitive-terms-read";
import { sharedBatchMaskFor } from "../chat/lib/shared-thread-mask";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { MAX_LENGTH } from "../lib/validators";
import { chargeRound, hasRoundAllowance, loadTaskAccount, taskAccessProblem } from "./account";
import { isTaskPaused } from "./cycle";
import { resolveRunPlace } from "./internal";
import { answerText, warmCompactionPays, warmContext, warmSummaryRequest } from "./warm-compaction-logic";

/** The summarising call's deadline, inside the claim on the thread (`THREAD_FOLD_CLAIM_TTL_MS`): `withRequestBudget` ends it earlier when the claim has less time left. */
const CALL_TIMEOUT_MS = 2 * 60_000;

/** Which of the owner's settings wants this thread condensed at the size it has now, if any. */
const wantedBy = async (
    ctx: QueryCtx,
    thread: OwnedThread,
    run: { contextTokens: number; model: string; organizationId?: string },
): Promise<"auto-compact" | "summaries" | undefined> => {
    if (await summariesOptedIn(ctx, thread, run.organizationId)) {
        return "summaries";
    }

    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", thread.userId))
        .first();
    const threshold = compactThresholdTokens(getModelContextWindow(run.model), settings?.autoCompactThreshold);

    return threshold !== undefined && run.contextTokens >= threshold ? "auto-compact" : undefined;
};

/** The time until the task's next run, when nothing is under way and that run would continue `threadId` with its history; else `undefined`. */
const idleBeforeNextRun = async (ctx: QueryCtx, task: Doc<"tasks">, threadId: string): Promise<number | undefined> => {
    if (task.activeCycle || !task.nextRunAt || (await isTaskPaused(ctx, task))) {
        return undefined;
    }

    const { destination } = await resolveRunPlace(ctx, task, 0);

    return destination.threadId === threadId && !destination.freshContext ? task.nextRunAt - ctx.now : undefined;
};

/** The cut to summarise now, claimed and paid for, or `null`: nothing asks for it, or it would not pay. */
export const claimWarmCompaction = internalMutation
    .input({
        contextTokens: v.number(),
        freshTokens: v.number(),
        /** The row the run's answer was saved as: anything after it means the thread went on. */
        messageId: v.string().max(MAX_LENGTH.id),
        model: v.string().max(MAX_LENGTH.long),
        reasoningTokens: v.number(),
        runId: v.id("taskRuns"),
        threadId: v.id("threads"),
    })
    .output(v.union(v.null(), v.object({ bySetting: v.boolean(), job: preparedValidator })))
    .mutation(async ({ args, ctx }) => {
        const { contextTokens, freshTokens, messageId, model, reasoningTokens, threadId } = args;
        const run = await ctx.db.get("taskRuns", args.runId);
        const task = run && run.status !== "running" ? await ctx.db.get("tasks", run.taskId) : null;
        const thread = ownedBy(await ctx.db.get("threads", threadId));

        if (!task || thread?.userId !== task.userId || (await isAccountDeletionUnderway(ctx, task.userId))) {
            return null;
        }

        const { organizationId, userId } = task;
        const idleMs = await idleBeforeNextRun(ctx, task, threadId);

        if (idleMs === undefined) {
            return null;
        }

        const setting = await wantedBy(ctx, thread, { contextTokens, model, ...(organizationId && { organizationId }) });

        if (setting === undefined) {
            return null;
        }

        // The call spends the chat allowance, as every other compaction does. Asked first, so a cut is claimed only for a call that is paid.
        const account = await loadTaskAccount(ctx, userId);

        if (!account || taskAccessProblem(account) !== undefined || !(await hasRoundAllowance(ctx, userId, account, "chat"))) {
            return null;
        }

        const { job } = await planCompaction(ctx, {
            ...(organizationId && { organizationId }),
            threadId,
            userId,
            whole: {
                isWorth: (foldedTokens) => warmCompactionPays({ contextTokens, foldedTokens, freshTokens, idleMs, reasoningTokens }),
                leafId: messageId,
            },
        });

        if (!job) {
            return null;
        }

        await chargeRound(ctx, userId, account, "chat");

        return { bySetting: setting === "summaries", job };
    });

/** Whether the person's and the organization's model rules, as they are now, still let the run's model read the thread. */
const isModelStillAllowed = async (ctx: ActionCtx, model: string, run: { organizationId?: string; threadId: string; userId: string }): Promise<boolean> => {
    const definition = MODEL_LOOKUP.get(model);

    return (
        definition !== undefined &&
        cachesWholeRequest(definition) &&
        backupFilterRejection(
            definition,
            await loadModelFilterRules(ctx, run.userId, await threadPolicySpace(ctx, run.threadId, run.organizationId ?? null)),
        ) === null
    );
};

/**
 * Compacts the thread of a round that just ended, when it pays. Never throws: the next run then sends the whole context, as before.
 * `lastRequest` is what `runHeadlessAgent` handed back.
 */
export const compactWhileWarm = async (
    ctx: ActionCtx,
    round: {
        lastRequest: NonNullable<HeadlessRunResult["lastRequest"]>;
        model: string;
        organizationId?: string;
        runId: Id<"taskRuns">;
        threadId: string;
        userId: string;
    },
): Promise<void> => {
    const { lastRequest, model, organizationId, runId, userId } = round;
    const threadId = round.threadId as Id<"threads">;

    try {
        const context = warmContext(lastRequest.request, Date.now());

        if (!context || !(await isModelStillAllowed(ctx, model, { organizationId, threadId, userId }))) {
            return;
        }

        const claim = await ctx.runMutation(internal.tasks.warm_compaction.claimWarmCompaction, {
            ...context,
            messageId: lastRequest.messageId,
            model,
            runId,
            threadId,
        });

        if (!claim) {
            return;
        }

        const { bySetting, job } = claim;

        // An empty text stores nothing and frees the claims, so the thread can be compacted another way.
        const text = await summarise(ctx, lastRequest.request, { claimedAt: job.foldClaimedAt, threadId, userId }).catch((error: unknown) => {
            console.warn(`[Tasks] The summary of thread ${threadId} failed; its context stays as it is:`, error);

            return "";
        });

        await ctx.runMutation(internal.agent.thread_summaries.finishThreadSummary, {
            ...(bySetting && { bySetting }),
            coveredCount: job.coveredCount,
            coveredUpToMessageId: job.coveredUpToMessageId,
            cutClaimedAt: job.cutClaimedAt,
            epoch: job.epoch,
            foldClaimedAt: job.foldClaimedAt,
            kind: "compact",
            ...(organizationId && { organizationId }),
            ...(job.previousSummaryId && { previousSummaryId: job.previousSummaryId }),
            ...(text !== "" && { summary: text }),
            taintedBy: job.taintedBy,
            threadId,
        });
    } catch (error) {
        console.warn(`[Tasks] Thread ${threadId} was not compacted after its run:`, error);
    }
};

const summarise = async (
    ctx: ActionCtx,
    request: Parameters<typeof warmSummaryRequest>[0],
    thread: { claimedAt: number; threadId: Id<"threads">; userId: string },
): Promise<string> => {
    // Timed from the thread's fold claim, and not sent once a path that closed the chat has cancelled it (`agent/model-requests.ts`).
    const answer = await withRequestBudget({ claimedAt: thread.claimedAt, ttlMs: THREAD_FOLD_CLAIM_TTL_MS }, CALL_TIMEOUT_MS, async (budget) => {
        await assertClaimHeld(ctx, { claimedAt: thread.claimedAt, key: thread.threadId, scope: THREAD_FOLD_CLAIM_SCOPE });

        return await request.model.doGenerate(warmSummaryRequest(request, budget));
    });

    ctx.log.event("tasks.warm_compaction", {
        cachedTokens: answer.usage.inputTokens.cacheRead ?? 0,
        inputTokens: answer.usage.inputTokens.total ?? 0,
        outputTokens: answer.usage.outputTokens.total ?? 0,
    });

    let text = answerText(answer);
    // The request went to the model as it was recorded, below the person's own mask, so what the answer holds of it is put back here.
    const mask = await readSensitiveTermMask(ctx, thread.userId);

    if (mask) {
        mask.adopt(text);
        text = mask.unmask(text);
    }

    // Kept masked in a thread others can read, as `summariseTranscript` keeps it.
    const shared = await sharedBatchMaskFor(ctx, thread.threadId, thread.userId);
    const summary = clampSummary(text);

    return shared ? shared.mask.mask(summary) : summary;
};
