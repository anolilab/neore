/** Sends a webhook's delivery to the person's computer, or lets it wait for that computer. What may be saved is `computer-target.ts`; how the run ends is `computer.ts`. */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation } from "../_generated/server";
import type { RunWait } from "../acp/lib/run-place";
import { judgeOthersPlace, RUN_LOOK_MS, RUN_WAIT_MS } from "../acp/lib/run-place";
import { HOST_START_CODES } from "../acp/lib/start";
import { startRun } from "../acp/run-start";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { pauseScopeOf } from "../chat/lib/pause-scope";
import { enqueueJob } from "../lib/job-queue";
import { patchRow } from "../lib/patch";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { deliveryPrompt } from "./computer-target";
import { dropDelivery, PAUSED_DELIVERY, skipDelivery, STALE_DELIVERY } from "./computer";
import { isLeftOrganizationRefusal } from "./failure-streak";
import { admitRun, giveBackClaim, settleExecution } from "./functions";

type Execution = Doc<"triggerExecutions">;

/** Deliveries of one trigger that wait for their computer at a time. One runs at once, so the next ones would only be skipped later. */
const MAX_WAITING = 5;

/** A look at a computer comes this much behind its time. */
const LOOK_SLACK_MS = 2000;

/** How long after the end of a wait its last look had its chance: a look that comes late too, and one more. */
const OVERDUE_MS = 3 * RUN_LOOK_MS;

/** Said again at each look, since the row does not hold it: the delivery's own claim, and how much of its admission still counts. */
const DELIVERY = {
    claim: v.optional(v.object({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.key), scope: v.string().max(MAX_LENGTH.short) })),
    /** `triggers.computerFrom` as it was accepted. */
    computerFrom: v.optional(v.number()),
    executionId: v.id("triggerExecutions"),
    /** Its filters are judged once more at the first look alone; the body stays the same. */
    filterPayload: v.optional(v.string()),
    /** The person pressed "Run now": a trigger that is off runs too. */
    manual: v.optional(v.boolean()),
    releaseUnlessRun: v.optional(v.boolean()),
};

interface Delivery {
    claim?: { claimedAt: number; key: string; scope: string };
    computerFrom?: number;
    executionId: Id<"triggerExecutions">;
    filterPayload?: string;
    manual?: boolean;
    releaseUnlessRun?: boolean;
}

/** The refusals of a start that say no more than "not now", as {@link judgeOthersPlace} calls them. */
const PASSING: Readonly<Partial<Record<string, RunWait>>> = {
    [HOST_START_CODES.busy]: "busy",
    [HOST_START_CODES.offline]: "offline",
    [HOST_START_CODES.rate_limited]: "busy",
};

/** A delivery that has not gone to its computer, with its trigger, or undefined when it is over: sent, called off, or gone with its trigger. */
const unsentOf = async (ctx: MutationCtx, executionId: Id<"triggerExecutions">): Promise<{ execution: Execution; trigger: Doc<"triggers"> } | undefined> => {
    const execution = await ctx.db.get("triggerExecutions", executionId);
    const trigger = execution?.status === "running" && execution.computer?.streamId === undefined ? await ctx.db.get("triggers", execution.triggerId) : null;

    return execution && trigger ? { execution, trigger } : undefined;
};

/** What the row keeps of the delivery itself, for whoever ends it. */
const keptOf = ({ claim, computerFrom, releaseUnlessRun }: Delivery) => {
    return {
        ...(claim && { claim: { ...claim, releaseUnlessRun: releaseUnlessRun === true } }),
        ...(computerFrom !== undefined && { computerFrom }),
    };
};

type Unsent = Parameters<typeof dropDelivery>[1];

/** The wait is over: the delivery is left out for what stood in its way at the last look. */
const skipWaited = async (ctx: MutationCtx, unsent: Unsent, { reason }: { reason: "computer_busy" | "computer_offline" }): Promise<void> => {
    await skipDelivery(ctx, unsent, reason === "computer_busy" ? "busy" : "offline");
};

/** Leaves a delivery out that was called off while it was on its way, or waited. Whether it did. */
const dropCalledOff = async (ctx: MutationCtx, unsent: Unsent, computerFrom: number | undefined): Promise<boolean> => {
    const { trigger } = unsent;

    // Asked at every look: the pause can have begun while it waited. One that is over by now has changed the mark below.
    if ((await pauseScopeOf(ctx, { userId: trigger.userId })) !== undefined) {
        await dropDelivery(ctx, unsent, PAUSED_DELIVERY);

        return true;
    }

    if (trigger.computerAgent === undefined || computerFrom !== trigger.computerFrom) {
        // Accepted before the trigger was switched, given another secret or changed, and read from the queue after it. Compared with the mark it was accepted under and
        // not by time: when a delivery came is known only once all of it is there, and its sender decides when that is.
        await dropDelivery(ctx, unsent, STALE_DELIVERY);

        return true;
    }

    return false;
};

/** It looks again in a minute, until {@link RUN_WAIT_MS} after its first look. Then it is left out, and not made up for. */
const waitForComputer = async (
    ctx: MutationCtx,
    { execution, trigger }: { execution: Execution; trigger: Doc<"triggers"> },
    delivery: Delivery,
    reason: RunWait,
): Promise<void> => {
    const { now } = ctx;
    const until = execution.computer?.wait?.until ?? now + RUN_WAIT_MS;
    const isFirst = execution.computer?.wait === undefined;
    const waiting = isFirst
        ? await ctx.db
              .query("triggerExecutions")
              .withIndex("by_triggerId_status", (q) => q.eq("triggerId", trigger._id).eq("status", "running"))
              .order("desc")
              .take(MAX_WAITING + 2)
        : [];

    // One that came in the same moment and was not looked at yet waits as well, or a burst would go past the limit.
    const isWaiting = ({ computer, startedAt }: Execution): boolean =>
        computer === undefined ? startedAt > now - RUN_WAIT_MS : computer.streamId === undefined && (computer.wait?.until ?? 0) > now;

    if (
        now >= until ||
        trigger.computerAgent === undefined ||
        waiting.filter((other) => other._id !== execution._id && isWaiting(other)).length >= MAX_WAITING
    ) {
        await skipDelivery(ctx, { ...delivery, execution, trigger }, reason);

        return;
    }

    const { agentLabel, deviceId, deviceName, folderLabel } = trigger.computerAgent;

    await ctx.db.patch("triggerExecutions", execution._id, {
        computer: {
            agentLabel,
            deviceId,
            deviceName,
            folderLabel,
            ...keptOf(delivery),
            wait: { lookAt: now + RUN_LOOK_MS, reason: `computer_${reason}`, until },
        },
    });

    if (isFirst) {
        // In this transaction, unlike the looks: the queue can lose one, and nothing else would end the wait.
        await runAfterWithRetry(
            ctx.scheduler,
            until - now + OVERDUE_MS,
            internal.triggers.computer_start.endOverdueWait,
            { executionId: execution._id },
            CLEANUP_RETRY,
        );
    }

    await enqueueJob(
        internal.triggers.computer_start.sendWaiting,
        {
            claim: delivery.claim,
            computerFrom: delivery.computerFrom,
            executionId: execution._id,
            manual: delivery.manual,
            releaseUnlessRun: delivery.releaseUnlessRun,
        },
        { delayMs: RUN_LOOK_MS + LOOK_SLACK_MS },
    );
};

/**
 * Judges a delivery as any run of a trigger, then the room on its computer, charges it and sends it there, in one transaction: so room that is free when it is judged is free
 * when it is used, and what waits or is left out costs nothing. A refused start is thrown, which takes all of it back; the caller says so with {@link refuseDelivery}.
 */
export const startDelivery = internalMutation
    .input(DELIVERY)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const found = await unsentOf(ctx, args.executionId);

        if (found === undefined) {
            return null;
        }

        const { execution, trigger } = found;
        const at = trigger.computerAgent;

        if ((await dropCalledOff(ctx, { ...args, execution, trigger }, args.computerFrom)) || at === undefined) {
            return null;
        }

        const wait = execution.computer?.wait;

        // The next look is on its way: this is a second delivery of the one before.
        if (wait !== undefined && ctx.now < wait.lookAt) {
            return null;
        }

        // The queue can bring a look late. What starts on a computer belongs to its moment, also when there is room by now.
        const overdue = wait !== undefined && ctx.now >= wait.until ? wait : undefined;

        let hasRoom = false;
        const refusal = await admitRun(ctx, {
            claim: args.claim,
            executionId: args.executionId,
            filterPayload: args.filterPayload,
            hasRoom: async () => {
                const standing = await judgeOthersPlace(ctx, trigger.userId, at);

                hasRoom = standing === "free" && overdue === undefined;

                if (standing !== "free") {
                    await ("skip" in standing
                        ? skipDelivery(ctx, { ...args, execution, trigger }, standing.skip)
                        : waitForComputer(ctx, { execution, trigger }, args, standing.wait));
                } else if (overdue !== undefined) {
                    await skipWaited(ctx, { ...args, execution, trigger }, overdue);
                }

                return hasRoom;
            },
            releaseUnlessRun: args.releaseUnlessRun,
            requireEnabled: args.manual !== true,
            triggerId: trigger._id,
        });

        if (typeof refusal === "string") {
            const hasLeft = isLeftOrganizationRefusal(refusal);

            await settleExecution(ctx, {
                error: refusal,
                executionId: execution._id,
                isDelivery: args.manual !== true,
                permanent: hasLeft,
                status: "failed",
                userFixable: hasLeft,
            });
        }

        if (refusal !== null || !hasRoom) {
            return null;
        }

        const { streamId, threadId } = await startRun(ctx, {
            at,
            id: execution._id,
            name: trigger.name,
            organizationId: trigger.organizationId,
            source: "webhook",
            text: deliveryPrompt(trigger.inputTemplate ?? "", execution.payload),
            title: `Trigger: ${trigger.name}`,
            userId: trigger.userId,
        });
        const { agentLabel, deviceId, deviceName, folderLabel } = at;

        await ctx.db.patch("triggerExecutions", execution._id, {
            computer: {
                agentLabel,
                deviceId,
                deviceName,
                folderLabel,
                streamId,
                ...keptOf(args),
                ...(args.manual === true && { isManual: true as const }),
            },
            threadId,
        });
        await patchRow(ctx.db, "triggers", trigger, { computerSkipTold: undefined, lastTriggeredAt: ctx.now, triggerCount: trigger.triggerCount + 1 });
        ctx.log.event("triggers.start_on_computer", { executionId: execution._id });

        return null;
    });

/** The end of a wait whose last look never came: the delivery is left out as by that look. */
export const endOverdueWait = internalMutation
    .input({ executionId: v.id("triggerExecutions") })
    .output(v.null())
    .mutation(async ({ args: { executionId }, ctx }) => {
        const found = await unsentOf(ctx, executionId);
        const computer = found?.execution.computer;

        if (found === undefined || computer?.wait === undefined) {
            return null;
        }

        const { claim, computerFrom, wait } = computer;
        const unsent = { ...found, claim, releaseUnlessRun: claim?.releaseUnlessRun };

        if (!(await dropCalledOff(ctx, unsent, computerFrom))) {
            await skipWaited(ctx, unsent, wait);
        }

        return null;
    });

/** A start was refused, and all of it was taken back: the delivery waits when that may pass, and has failed with the words otherwise. Nothing for one that did start. */
export const refuseDelivery = internalMutation
    .input({ ...DELIVERY, code: v.optional(v.string()), error: v.string() })
    .output(v.null())
    .mutation(async ({ args: { code, error, ...delivery }, ctx }) => {
        const found = await unsentOf(ctx, delivery.executionId);

        if (found === undefined) {
            return null;
        }

        const passing = code === undefined ? undefined : PASSING[code];

        if (passing !== undefined) {
            await waitForComputer(ctx, found, delivery, passing);

            return null;
        }

        const hasLeft = code === HOST_START_CODES.left_organization;

        // One with a code is a rule of the person's or of their organization, or something of the computer's: it stands until they change it.
        await settleExecution(ctx, {
            error,
            executionId: delivery.executionId,
            permanent: hasLeft,
            status: "failed",
            userFixable: code !== undefined && code !== HOST_START_CODES.failed,
        });

        if (delivery.claim) {
            await giveBackClaim(ctx, delivery.claim, found.trigger._id, delivery.releaseUnlessRun === true, delivery.executionId);
        }

        return null;
    });

export const sendToComputer = async (ctx: Pick<ActionCtx, "runMutation">, delivery: Delivery): Promise<void> => {
    try {
        await ctx.runMutation(internal.triggers.computer_start.startDelivery, delivery);
    } catch (error) {
        console.error(`[Triggers] Delivery ${delivery.executionId} could not start its agent:`, error);

        const refused = error instanceof LunoraError ? error : undefined;

        await ctx.runMutation(internal.triggers.computer_start.refuseDelivery, {
            ...delivery,
            code: (refused?.data as { code?: string } | undefined)?.code,
            error: refused?.message ?? "The agent on your computer could not be started. Try again later.",
        });
    }
};

/** Another look at the computer, for a delivery that waits. */
export const sendWaiting = internalAction
    .input(DELIVERY)
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await sendToComputer(ctx, args);

        return null;
    });
