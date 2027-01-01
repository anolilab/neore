/** How a webhook's run on the person's computer ends, and what becomes of a delivery that never gets there. A chat or a notice names the trigger, never what a sender wrote. */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { stopHostTurn } from "../acp/lib/finish";
import { liveHostTurns } from "../acp/lib/origin";
import type { RunEnd } from "../acp/lib/run-origin";
import { standingOfTurn } from "../acp/lib/run-standing";
import { pauseScopeOf } from "../chat/lib/pause-scope";
import { isLiveStream } from "../chat/streaming/persistent/host";
import type { AgentPlace } from "../devices/lib/state";
import { patchRow } from "../lib/patch";
import { notifyQuietly } from "../notifications/notify";
import type { NotificationOutcome } from "../notifications/validators";
import { finishedText } from "../tasks/computer-agent";
import type { TaskComputerRun } from "../tasks/validators";
import type { DeliveryRefusal } from "./computer-target";
import { DELIVERY_REFUSALS } from "./computer-target";
import { giveBackClaim, recordFiltered, settleExecution, settleFailureStreak } from "./functions";
import { pausedNoticeBody } from "./failure-streak";

type Execution = Doc<"triggerExecutions">;
type Stream = Doc<"persistentStreams">;
type Trigger = Doc<"triggers">;

const TRIGGERS_PAGE = "/dashboard/settings/chat/triggers";

/** Another mark than the one before, also within one millisecond. */
export const nextComputerFrom = ({ computerFrom = 0 }: Pick<Trigger, "computerFrom">, now: number): number => Math.max(now, computerFrom + 1);

/** Rows of a trigger read to end what waits, the newest: more than wait at a time, and few enough that their bodies (up to 1 MiB each) fit one transaction. */
const UNSENT_READ = 20;

interface Notice {
    body: string;
    /** The trigger is off until they have cured the cause. */
    isPaused?: boolean;
    key: string;
    outcome: NotificationOutcome;
    threadId?: string;
}

const notifyOf = async (ctx: MutationCtx, trigger: Trigger, { body, isPaused = false, key, outcome, threadId }: Notice): Promise<void> => {
    await notifyQuietly(ctx, {
        body,
        dedupeKey: key,
        link: threadId === undefined ? TRIGGERS_PAGE : `/chat/${threadId}`,
        outcome,
        title: trigger.name,
        type: "trigger",
        userId: trigger.userId,
        ...(isPaused && { waitsForPerson: true }),
    });
};

/** What the history says of a delivery that a pause left out (`held-runs.ts` too). */
export const PAUSED_DELIVERY = "Skipped: paused. A delivery for an agent on your computer is not kept.";

/** Of one whose trigger somebody, or the end of its plugin, switched off. */
export const SWITCHED_OFF_DELIVERY = "Skipped: the trigger was switched off.";

/** And of one that was accepted before something changed. */
export const STALE_DELIVERY = "Skipped: it came before the trigger was changed or switched off, or before everything was paused.";

interface Unsent {
    claim?: { claimedAt: number; key: string; scope: string };
    execution: Execution;
    releaseUnlessRun?: boolean;
    trigger: Trigger;
}

/** Leaves a delivery out that is not to start: its row goes, the history has the reason, and its claim goes back, so the sender can deliver it again. */
export const dropDelivery = async (ctx: MutationCtx, { claim, execution, releaseUnlessRun, trigger }: Unsent, reason: string): Promise<void> => {
    await ctx.db.delete("triggerExecutions", execution._id);
    await recordFiltered(ctx, trigger._id, reason, undefined);

    if (claim) {
        await giveBackClaim(ctx, claim, trigger._id, releaseUnlessRun === true, execution._id);
    }
};

/**
 * A delivery the computer could not take. It is not made up for, and its claim goes back, so the sender can deliver it again. All in a row for one reason are the trigger's one
 * row of skips and one notice: until a run starts, whatever is delivered in between (a sender can have the filters miss). A reason only the person can cure counts toward the pause of the trigger.
 */
export const skipDelivery = async (ctx: MutationCtx, delivery: Unsent, refusal: DeliveryRefusal): Promise<void> => {
    const { execution, trigger } = delivery;
    const { outcome, text } = DELIVERY_REFUSALS[refusal];

    await dropDelivery(ctx, delivery, text);
    await ctx.db.patch("triggers", trigger._id, { computerSkipTold: refusal });

    const isPaused = await settleFailureStreak(ctx, trigger, execution.startedAt, outcome);

    if (isPaused) {
        // What the pause ended wrote its own reason into the one row of skips. This one says what to cure.
        await recordFiltered(ctx, trigger._id, text, undefined);
    }

    if (isPaused || trigger.computerSkipTold !== refusal) {
        await notifyOf(ctx, trigger, {
            body: isPaused ? pausedNoticeBody(text, outcome === "permanent") : text,
            isPaused,
            key: `trigger-${isPaused ? "paused" : "skipped"}:${trigger._id}:${execution._id}`,
            outcome: "skipped",
        });
    }
};

/** The delivery whose first message this turn answers. A later message in the same chat is the person's own and belongs to none. */
const deliveryOfTurn = async (ctx: Pick<MutationCtx, "db">, stream: Stream): Promise<Execution | null> => {
    const id = stream.hostOrigin === undefined ? null : ctx.db.normalizeId("triggerExecutions", stream.hostOrigin.id);
    const execution = id === null ? null : await ctx.db.get("triggerExecutions", id);

    return execution?.computer?.streamId === stream._id ? execution : null;
};

/**
 * Ends what has not reached an agent yet: the trigger was switched off or on, given another secret or other filters, or taken from the computer, so nothing that came before may
 * start any more. What is still on its way in a queue has no row to end: it carries the `computerFrom` it was accepted under, which is another from here on. A run at work goes on, until somebody stops it in
 * its chat.
 */
export const endUnsent = async (ctx: MutationCtx, trigger: Trigger, reason: string): Promise<void> => {
    if (trigger.computerAgent === undefined) {
        return;
    }

    await ctx.db.patch("triggers", trigger._id, { computerFrom: nextComputerFrom(trigger, ctx.now) });

    // Its turns by themselves: behind a burst of deliveries the one that was sent is not among the newest rows.
    const turns = await liveHostTurns(ctx, trigger.userId);

    for (const stream of turns) {
        // By what is known of the agent: a turn that was taken up again after its computer slept streams before the agent was heard of.
        const isUnsent = stream.hostState === "accepted" || stream.hostState === "received";
        const execution = isUnsent && stream.hostOrigin?.source === "webhook" ? await deliveryOfTurn(ctx, stream) : null;

        if (execution?.triggerId === trigger._id) {
            await stopHostTurn(ctx, stream, ctx.now);
        }
    }

    const running = await ctx.db
        .query("triggerExecutions")
        .withIndex("by_triggerId_status", (q) => q.eq("triggerId", trigger._id).eq("status", "running"))
        .order("desc")
        .take(UNSENT_READ);

    for (const execution of running) {
        if (execution.computer === undefined || execution.computer.streamId !== undefined) {
            continue;
        }

        const { claim } = execution.computer;

        await dropDelivery(ctx, { claim, execution, releaseUnlessRun: claim?.releaseUnlessRun, trigger }, reason);
    }
};

/**
 * Everything of a person's is paused: what came before it starts nothing on their computer, also when the pause is over before the next look. By the mark alone, which the
 * look and the computer's taking of the call compare, as a person can have many triggers.
 */
export const endUnsentOfPerson = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const triggers = await ctx.db
        .query("triggers")
        .withIndex("by_userId_type_enabled", (q) => q.eq("userId", userId).eq("type", "webhook"))
        .collect();

    for (const trigger of triggers) {
        if (trigger.computerAgent !== undefined) {
            await ctx.db.patch("triggers", trigger._id, { computerFrom: nextComputerFrom(trigger, ctx.now) });
        }
    }
};

/** A turn taken up again after its computer slept was told as failed before: what it ends with now is news, each time. */
const newsOf = ({ hostRevivedAt }: Stream): string | undefined => (hostRevivedAt === undefined ? undefined : `resumed-${String(hostRevivedAt)}`);

const settle = async (ctx: MutationCtx, stream: Stream, end: RunEnd): Promise<void> => {
    const execution = await deliveryOfTurn(ctx, stream);
    const trigger = execution?.status === "running" ? await ctx.db.get("triggers", execution.triggerId) : null;

    if (!execution?.computer || !trigger) {
        return;
    }

    if (end.kind === "done") {
        await settleExecution(ctx, {
            detail: finishedText(end.counts, "Nothing checked the result. Look at it in the chat before you build or run anything there."),
            executionId: execution._id,
            news: newsOf(stream),
            status: "completed",
            threadId: execution.threadId,
        });

        return;
    }

    const { claim } = execution.computer;
    const unsent: Unsent = { claim, execution, releaseUnlessRun: claim?.releaseUnlessRun, trigger };

    if (end.kind === "left_out") {
        // The second switch is never on without the first, and its words name both.
        await skipDelivery(ctx, unsent, end.reason === "switch_off" ? "others_off" : end.reason);

        return;
    }

    // A pause began, or the trigger was changed, before the computer took it (`placeOf`).
    if (end.kind === "failed" && end.code === "unattended_called_off") {
        await dropDelivery(ctx, unsent, (await pauseScopeOf(ctx, { userId: trigger.userId })) === undefined ? STALE_DELIVERY : PAUSED_DELIVERY);

        return;
    }

    // The agent never had it, so the sender can deliver it again: once the person has cured what was in the way, or changed the trigger.
    if (claim && end.neverSent === true) {
        await giveBackClaim(ctx, claim, trigger._id, claim.releaseUnlessRun, execution._id);
    }

    // Ended before it was done, and nothing is broken: by the person, who is told nothing, or since nobody answered.
    if (end.kind === "stopped" || end.code === "unattended_unanswered") {
        await patchRow(ctx.db, "triggerExecutions", execution, {
            completedAt: ctx.now,
            error: end.kind === "stopped" ? undefined : end.message,
            status: "stopped",
        });

        if (end.kind !== "stopped") {
            await notifyOf(ctx, trigger, {
                body: end.message,
                key: [`trigger:${execution._id}`, newsOf(stream)].filter(Boolean).join(":"),
                outcome: "stopped",
                threadId: execution.threadId,
            });
        }

        return;
    }

    await settleExecution(ctx, {
        error: end.message,
        executionId: execution._id,
        news: newsOf(stream),
        permanent: end.outcome === "permanent",
        status: "failed",
        threadId: execution.threadId,
        userFixable: end.outcome === "user-fixable" || end.outcome === "permanent",
    });
};

/** Where a delivery on its way is to go, or null once the trigger is off, gone, was changed since, or the person paused everything. */
const placeOf = async (ctx: Pick<QueryCtx, "db">, userId: string, id: string): Promise<AgentPlace | null> => {
    const executionId = ctx.db.normalizeId("triggerExecutions", id);
    const execution = executionId === null ? null : await ctx.db.get("triggerExecutions", executionId);
    const trigger = execution?.status === "running" ? await ctx.db.get("triggers", execution.triggerId) : null;

    if (
        trigger?.userId !== userId ||
        trigger.computerAgent?.deviceId !== execution?.computer?.deviceId ||
        trigger.computerFrom !== execution?.computer?.computerFrom
    ) {
        return null;
    }

    if ((await pauseScopeOf(ctx, { userId })) !== undefined) {
        return null;
    }

    return trigger.enabled || execution?.computer?.isManual === true ? (trigger.computerAgent ?? null) : null;
};

/** Not once the trigger was changed: it was given up by then, so no change could end it, and the computer may not have handed the prompt over yet. */
const mayReopen = async (ctx: MutationCtx, stream: Stream): Promise<boolean> => {
    const execution = await deliveryOfTurn(ctx, stream);
    const trigger = execution?.status === "failed" ? await ctx.db.get("triggers", execution.triggerId) : null;

    return trigger !== null && trigger.computerFrom === execution?.computer?.computerFrom;
};

const reopen = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const execution = await deliveryOfTurn(ctx, stream);

    if (execution?.status === "failed") {
        await patchRow(ctx.db, "triggerExecutions", execution, { completedAt: undefined, error: undefined, status: "running" });
    }
};

/** Where a delivery stands on its computer, for the person who waits for it. */
export const deliveryStanding = async (ctx: Pick<QueryCtx, "db">, { computer, status }: Execution): Promise<TaskComputerRun | null> => {
    if (computer === undefined || status !== "running") {
        return null;
    }

    if (computer.streamId === undefined) {
        return computer.wait === undefined ? null : { reason: computer.wait.reason, state: "waiting_for_computer", until: computer.wait.until };
    }

    const turn = await ctx.db.get("persistentStreams", computer.streamId);

    return standingOfTurn(turn !== null && isLiveStream(turn) ? turn : undefined);
};

/** The computer says only after the delivery was ended here that its agent never had it. */
const unreached = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const execution = await deliveryOfTurn(ctx, stream);
    const claim = execution?.computer?.claim;

    if (execution && claim) {
        await giveBackClaim(ctx, claim, execution.triggerId, claim.releaseUnlessRun, execution._id);
    }
};

/** What the run layer asks of a delivery (`acp/lib/run-origin.ts`). */
export const deliveryOwner = { mayReopen, placeOf, reopen, settle, unreached };
