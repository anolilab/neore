/**
 * What the end of a round writes, whoever ends it: the state machine (`internal.ts`), a person's decision (`functions.ts`) and a coding agent on the person's
 * computer (`computer.ts`).
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { noteShardDue } from "../lib/shard-housekeeping";
import { queueMessengerDelivery } from "../notifications/messenger-delivery";
import { notifyQuietly } from "../notifications/notify";
import { RELEASED_CHECK } from "./check-state";
import { firstStuckCheckAt, waitEndsAt } from "./logic";

const RESULT_SUMMARY_MAX = 600;

export const summarise = (answer: string | undefined): string | undefined => {
    if (!answer) {
        return undefined;
    }

    const trimmed = answer.trim();

    return trimmed.length > RESULT_SUMMARY_MAX ? `${trimmed.slice(0, RESULT_SUMMARY_MAX - 1)}…` : trimmed;
};

/**
 * The next start of a task that waits after each run (`waitAfterRunMinutes`), counted from `now`, the moment its run ended. Every write
 * that ends a run spreads this; a task on a clock schedule gets nothing, as its slot is already set. Also wakes the shard for it.
 *
 * A wait whose end nobody armed is not lost: the sweep never leaves such a task without a `nextRunAt` (`checkDueTasks`). Only a stopped
 * one has none, and it stays stopped.
 */
export const nextWait = async (ctx: MutationCtx, task: Doc<"tasks">, now: number): Promise<{ nextRunAt?: number }> => {
    if (task.waitAfterRunMinutes === undefined || task.nextRunAt === undefined) {
        return {};
    }

    const nextRunAt = waitEndsAt(task.waitAfterRunMinutes, now);

    await noteShardDue(ctx, nextRunAt, task.userId);

    return { nextRunAt };
};

/**
 * What every path that fails a task writes: the error, and no `resultSummary`,
 * so an earlier run's result is never shown as the outcome of the one that
 * failed (`tasks/AGENTS.md`). The earlier answer stays on its own `taskRuns` row.
 */
export const failedTaskPatch = (lastError: string, now: number) => {
    return {
        ...RELEASED_CHECK,
        activeCycle: undefined,
        lastError,
        resultSummary: undefined,
        status: "failed" as const,
        stuckCheckAt: firstStuckCheckAt(now),
        updatedAt: now,
    };
};

/**
 * The inbox entry for a round that ended: done (success), failed, or waiting
 * for review (a failure the user decides on). Deduped per run, since a queue
 * redelivery can reach `completeRound` twice — its status check stops the
 * second write, and the key stops a second notification regardless.
 */
export const notifyTaskRound = async (
    ctx: MutationCtx,
    task: Doc<"tasks">,
    run: Doc<"taskRuns">,
    outcome: "failure" | "success",
    detail: string | undefined,
    threadId: string | undefined,
    {
        news,
        opensChat = outcome === "success",
        waitsForPerson = false,
    }: {
        /** The round ended before and was told: what sets this end apart from that one. */
        news?: string;
        /** The notice leads to the run's chat, where the person goes on. Else to the tasks board, where a review and a retry are. */
        opensChat?: boolean;
        /** A round that stopped for the person's review reads `failure` in the inbox but is not a failure to push: it waits for them. */
        waitsForPerson?: boolean;
    } = {},
): Promise<void> => {
    await notifyQuietly(ctx, {
        dedupeKey: ["task", run._id, news].filter(Boolean).join(":"),
        emailOutcome: Boolean(detail),
        link: opensChat && threadId ? `/chat/${threadId}` : "/tasks",
        outcome,
        title: task.title,
        type: "task",
        userId: task.userId,
        ...(detail && { body: detail }),
        ...(waitsForPerson && { waitsForPerson }),
    });

    // Only a finished run that has a chat; the link and name are generic (`notifications/messenger-delivery.ts`). A round settles
    // once and nothing settles it again, so an announcement whose schedule failed is dropped, not retried (a routine's run, which a
    // redelivered settlement reaches again, keeps it owed instead).
    if (outcome === "success" && threadId && task.deliverTo) {
        await queueMessengerDelivery(ctx, {
            connectionId: task.deliverTo,
            kind: "task",
            name: task.title,
            runKey: run._id,
            sourceId: task._id,
            threadId,
            userId: task.userId,
        });
    }
};
