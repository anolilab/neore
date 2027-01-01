/**
 * "Check first": a scheduled routine looks at its own sources before its agent runs, and runs only when something is new.
 *
 * Order of a run (`executeTrigger`): the quiet check, then this, then the quiet window, admission and the thread. A run
 * this skips creates no thread, sends no notification and is not charged; it is recorded `filtered` with its reason.
 *
 * 1. **Code check** (`lookAtSources`): each source is compared with its cursor. A page is its visible text's hash, a thread
 *    the rows past the last one seen. Nothing differs and every source was readable: skip, with no claim and no model.
 *    A source that cannot be read is a failed check, never "nothing new": the routine runs (the person's routine is not
 *    silenced by a page that is down), told that one source could not be read, and that source's cursor stays where it was.
 * 2. **Claim** (`claimPrecheck`): the cursors only move when a run that was given the change settles, so two runs that
 *    overlap would both read the same unmoved cursor and deliver the same change twice. The claim takes the cursors for one
 *    run: it is refused while another run holds them (`inFlight`) or after one committed since this run read them (`rev`).
 *    A run that died is replaced after `PRECHECK_IN_FLIGHT_HORIZON_MS`.
 * 3. **Model gate** (only with `precheck.model`): one utility-model call over the change, no tools, that may answer
 *    `{ work: false }`. Anything else (cap reached, no allowed model, a refusal, a timeout, unreadable output, `work: true`)
 *    runs the agent. A skip is remembered by content (`judged`), so the same content is not judged again every slot.
 *
 * The cursor commits (`settlePrecheck`) only when the run that was given the change completed, so a failed run reads the same
 * window again. It is never moved at check time. A manual "Run now" is never checked and never moves a cursor.
 *
 * What was seen reaches the run only as `<event-data>` (`buildEventPayload`): data, never instructions. A page is fetched
 * through the SSRF-guarded fetch of the event sources.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import type { JudgePorts, PrecheckPart, Survey } from "../lib/check-first";
import {
    advancedState,
    hasStandingUnreadable,
    judgeChanges,
    judgedSignatures,
    makeModelJudge,
    mayJudge,
    mergedCursors,
    normalizeCheckSources,
    PRECHECK_IN_FLIGHT_HORIZON_MS,
    PRECHECK_MODEL_LIMIT,
    precheckInput,
    precheckParts,
    readabilityState,
    sourceKey,
    surveySources,
} from "../lib/check-first";
import { patchRow } from "../lib/patch";
import { notifyQuietly } from "../notifications/notify";
import { eventCheckContextFor } from "./events";
import type { EventCheckContext } from "./event-sources/types";
import type { PrecheckConfig, PrecheckCursor, PrecheckState } from "./validators";
import { vPrecheckCursor } from "./validators";

// The part shared with a recurring task's check (`tasks/precheck.ts`), under the names this module's callers use.
export type { PrecheckPart } from "../lib/check-first";
export {
    advancedState,
    invalidatedState,
    parseNothingToDo,
    PRECHECK_IN_FLIGHT_HORIZON_MS,
    PRECHECK_MODEL_LIMIT,
    PRECHECK_UNREADABLE_SLOTS,
    prunedUnreadable,
    readabilityState,
    reviewPrecheckInput,
    samePrecheck,
    SETTLE_RETRY_DELAYS_MS,
    settleWithRetry,
    sourceKey,
    UNREADABLE_NOTE,
} from "../lib/check-first";

export const NOTHING_NEW_REASON = "Nothing new since the last look";
/** The run log's reason for a slot whose claim could not be taken even on a second try: it is skipped, never run without the claim. */
export const CLAIM_FAILED_REASON = "Could not take the check this slot; it will look again at the next one";
/** The run log's reason for a slot skipped because the routine was edited while its check was under way: the next slot looks under the edited routine. */
export const EDITED_WHILE_CHECKING_REASON = "The routine was edited while it was being checked; it will look again at the next slot";
export const ANOTHER_RUN_REASON = "Another run is already reporting these changes";
/** What the routine's `lastError` and the owner's notice say: a plain reason, never a thread's title or a page's text. */
export const UNREADABLE_SOURCE_REASON =
    "A page or thread this routine checks first can no longer be read (a page may be gone or no longer match its selector; a thread may have been locked, unshared or deleted). The routine still runs without it. Fix or remove that source in the routine's settings.";
/**
 * What the routine's `lastError` says when a completed run could not save where its check had got to, after trying again: the hold is left as it
 * is (it lapses on its own), so a later slot may report the same change once more. Cleared by the next run that completes.
 */
export const SETTLE_LOST_REASON =
    "The last run finished, but where its check had got to could not be saved. The routine may report the same change again at a later run.";

// ============================================================================
// The saved option
// ============================================================================

/**
 * The option as it is stored: trimmed, bounded and with no source twice. Refuses what could never work, so the owner hears
 * about it when saving. A thread is verified by the caller (it needs the database). Only a scheduled routine has the option.
 */
export const normalizePrecheck = (config: PrecheckConfig, type: Doc<"triggers">["type"]): PrecheckConfig => {
    if (type !== "schedule") {
        throw new LunoraError("BAD_REQUEST", "Only a scheduled routine can check first. Watch a page or thread with an event trigger instead.");
    }

    return normalizeCheckSources(config);
};

/** Whether this run is checked first: a scheduled run of a routine that asked for it. A manual "Run now" is never checked. */
export const isPrechecked = (trigger: Pick<Doc<"triggers">, "precheck" | "type">, manual: boolean): boolean =>
    !manual && trigger.type === "schedule" && (trigger.precheck?.sources.length ?? 0) > 0;

// ============================================================================
// One run's check
// ============================================================================

/** The outside world one run's check needs, so a test supplies it. */
export interface PrecheckPorts extends JudgePorts {
    /** Moves cursors of threads past rows that held no reply, when the check skips. Best effort: a refusal changes nothing. */
    advance: (args: { cursors: PrecheckCursor[]; expectedRev: number | undefined }) => Promise<void>;
    check: EventCheckContext;
    /** Takes the cursors for this run. `false`: another run holds them, or one committed since this run read them. */
    claim: (args: { expectedRev: number | undefined; startedAt: number; token: string }) => Promise<boolean>;
    /** Counts, per source, the slots in a row it was unreadable for a reason the owner can fix, and clears a count that is over. Best effort. */
    reportReadability: (args: { at: number; readable: string[]; unreadable: string[] }) => Promise<void>;
    /** Gives the cursors back, remembering what the model found nothing to do for. */
    /** Resolves to whether the verdict was recorded: `false` when the routine was edited since the claim, which makes the verdict stale. */
    settleSkip: (args: {
        /** Cursors of threads that held no reply, moved past those rows in the same write as the verdict: a skip must not leave a scan stuck behind them. */
        advance: PrecheckCursor[];
        expectedRev: number | undefined;
        judged: { key: string; signature: string }[];
        startedAt: number;
        token: string;
    }) => Promise<boolean>;
}

export type PrecheckDecision =
    | { reason: string; run: false }
    | {
          /** Set once the cursors are taken; the run must settle them (`settlePrecheck`). */
          claim?: { cursors: PrecheckCursor[]; keys: string[]; rev: number | undefined; startedAt: number; token: string };
          /** What was seen, as data, ahead of the routine's own input. Absent when there is nothing to add. */
          input?: string;
          /** The same, piece by piece, so a thread's text can be read again at the point of use (`reviewPrecheckInput`). */
          parts?: PrecheckPart[];
          run: true;
          /** A source could not be read at the check. */
          unreadable?: boolean;
      };

/**
 * Takes the claim, trying once more when it throws. `undefined` when it throws both times (a persistent failure); otherwise whether it was taken.
 */
const takeClaim = async (ports: PrecheckPorts, expectedRev: number | undefined, startedAt: number, token: string): Promise<boolean | undefined> => {
    try {
        return await ports.claim({ expectedRev, startedAt, token });
    } catch (firstError) {
        console.warn(`[Triggers] Could not take a routine's check cursors, trying once more (${firstError instanceof Error ? firstError.name : "unknown"}).`);
    }

    try {
        return await ports.claim({ expectedRev, startedAt, token });
    } catch (error) {
        console.error("[Triggers] Could not take a routine's check cursors, skipping this slot:", error);

        return undefined;
    }
};

/**
 * Tells the count of unreadable slots what this slot saw, and when (`at`: reports can reach the mutation out of order, and an older one must not
 * undo a newer). A source, page or thread, that failed for a reason the owner can fix (a thread nobody can read any more, a page that answers 404 or
 * whose selector matches nothing) counts one more; one that read ends its streak, and is reported on every look that reads it, with a streak or
 * without, so a late failure of an older slot cannot make one. A failure that heals on its own (an outage, a 5xx, a timeout) says nothing about the
 * source and is neither counted nor does it end a streak. The save cannot check a thread's access (`assertThreadWatchable`), and nothing can say a
 * page will go on answering, so this is the backstop for both. Best effort, like the check itself.
 */
const reportSourceReadability = async (ports: PrecheckPorts, { readable, unreadable }: Survey["readability"], at: number): Promise<void> => {
    if (unreadable.length === 0 && readable.length === 0) {
        return;
    }

    await ports.reportReadability({ at, readable, unreadable }).catch((error: unknown) => {
        console.error("[Triggers] Could not record whether a routine's source could be read:", error);
    });
};

/**
 * Decides whether this run goes ahead. `routine` is the owner's own text saying what the routine is for (for the model gate).
 * It never throws for a failed source, a refused claim or a failed model: only a failed settle of a skip escapes, and the
 * caller treats a throw as "run" too.
 */
export const precheckRun = async (
    ports: PrecheckPorts,
    trigger: Pick<Doc<"triggers">, "precheck" | "precheckState">,
    routine: string,
    now: number,
): Promise<PrecheckDecision> => {
    const config = trigger.precheck;

    if (!config || config.sources.length === 0) {
        return { run: true };
    }

    const survey = await surveySources(ports.check, config.sources, trigger.precheckState?.cursors ?? [], routine);
    const { advances, live, unreadable } = survey;

    await reportSourceReadability(ports, survey.readability, now);

    if (live.length === 0 && !unreadable) {
        if (advances.length > 0) {
            await ports.advance({ cursors: advances, expectedRev: trigger.precheckState?.rev }).catch((error: unknown) => {
                console.error("[Triggers] Could not move a routine's thread cursor past rows without a reply:", error);
            });
        }

        return { reason: NOTHING_NEW_REASON, run: false };
    }

    // The run's identity: the same for every try of its claim, and its own for nothing else. The start time cannot be it, two runs can share one.
    const startedAt = now;
    const token = crypto.randomUUID();
    const claimed = await takeClaim(ports, trigger.precheckState?.rev, startedAt, token);

    // A claim that cannot be taken is not "nobody holds it": without it two overlapping slots could both run the agent on the same change.
    // The slot is skipped and says so in the run log, and the cursors stay where they were, so the next slot looks again.
    if (claimed === undefined) {
        return { reason: CLAIM_FAILED_REASON, run: false };
    }

    if (!claimed) {
        return { reason: ANOTHER_RUN_REASON, run: false };
    }

    // A run that was given the changes also takes the cursors of threads that held no reply: it read past those rows.
    const claim = {
        cursors: [...live.map((look) => look.next), ...advances],
        keys: config.sources.map((source) => sourceKey(source)),
        rev: trigger.precheckState?.rev,
        startedAt,
        token,
    };

    // What the gate may be asked about, and why, is `mayJudge`.
    if (mayJudge(config, survey, routine)) {
        const verdict = await judgeChanges(ports, live, routine);

        if (verdict) {
            let recorded: boolean;

            try {
                recorded = await ports.settleSkip({
                    advance: advances,
                    expectedRev: claim.rev,
                    judged: judgedSignatures(live),
                    startedAt,
                    token,
                });
            } catch (error) {
                // The verdict could not be recorded, so the slot is not skipped on it: the agent runs holding the claim it took, and the run
                // lets it go like any other (`settlePrecheckHold`).
                console.error("[Triggers] Could not record a routine's model verdict, running the agent:", error);

                return { claim, input: precheckInput(live, unreadable), parts: precheckParts(live), run: true, unreadable };
            }

            // The routine was edited while the model was judging: the verdict was about the routine as it was, and the claim was let go with it.
            // The slot cannot run either: the run reads the routine it loaded at its start, which is the one that was edited, and with no claim nothing
            // would be committed, so the next slot would deliver the same change again. It is skipped, and the next slot looks under the edited routine.
            if (!recorded) {
                return { reason: EDITED_WHILE_CHECKING_REASON, run: false };
            }

            return { reason: verdict.reason ? `Nothing to do: ${verdict.reason}` : "Nothing new for this routine", run: false };
        }
    }

    return { claim, input: precheckInput(live, unreadable), parts: precheckParts(live), run: true, unreadable };
};

// ============================================================================
// The cursors' state (pure, so a test reads the rules)
// ============================================================================

/**
 * The state after a run takes the cursors, or `undefined` when it may not. Taking them is idempotent per run: the hold that is this run's own
 * (`own`: the stored holder is its token, and the start is the same), at the revision it claimed, is its own whatever its age (a first try
 * that committed and lost its answer is tried again), and the state comes back as it is. The start time alone is not an identity: two runs
 * can start in the same millisecond, and the second must be refused.
 */
export const claimedState = (
    state: PrecheckState | undefined,
    expectedRev: number | undefined,
    startedAt: number,
    now: number,
    own = false,
): PrecheckState | undefined => {
    if ((state?.rev ?? 0) !== (expectedRev ?? 0)) {
        return undefined;
    }

    if (own && state?.inFlight?.startedAt === startedAt) {
        return state;
    }

    if (state?.inFlight && now - state.inFlight.startedAt < PRECHECK_IN_FLIGHT_HORIZON_MS) {
        return undefined;
    }

    return { cursors: state?.cursors ?? [], inFlight: { startedAt }, ...(state?.rev !== undefined && { rev: state.rev }) };
};

/**
 * Whether a settlement is accepted: the run still holds the cursors (`inFlight` is its own: `own` is that the stored holder is its token, and the
 * start is the same) and the routine has not been edited since it claimed them (`rev` is the one it claimed at). Otherwise the run only lets go,
 * and what it read, judged or would commit is dropped.
 */
export const settlementAccepted = (state: PrecheckState | undefined, args: { expectedRev?: number; own: boolean; startedAt: number }): boolean =>
    args.own && state?.inFlight?.startedAt === args.startedAt && (state.rev ?? 0) === (args.expectedRev ?? 0);

/**
 * The state after the run that holds the cursors settles, or `undefined` when it no longer does (a later run replaced it after
 * the horizon). `commit` are the cursors of what the run was given (completed runs only); `judged` marks content the model gate
 * found nothing to do for. Cursors of sources no longer checked are dropped.
 */
export const settledState = (
    state: PrecheckState | undefined,
    args: {
        /** Cursors moved past rows that held no reply, merged into what is there: nothing was delivered, so the revision does not move. */
        advance?: ReadonlyArray<PrecheckCursor>;
        commit?: ReadonlyArray<PrecheckCursor>;
        /** The revision the run claimed the cursors at. The routine was edited since when it differs: the run only lets go. */
        expectedRev?: number;
        judged?: ReadonlyArray<{ key: string; signature: string }>;
        keys: ReadonlyArray<string>;
        now: number;
        /** The stored holder is this run's token (`claimedState`). */
        own: boolean;
        startedAt: number;
    },
): PrecheckState | undefined => {
    if (!args.own || state?.inFlight?.startedAt !== args.startedAt) {
        return undefined;
    }

    // An edit moved the revision while the run was underway (`invalidatedState`): what it read, judged or would commit is about the
    // routine as it was. It lets go of the claim and writes nothing.
    if (!settlementAccepted(state, args)) {
        return { cursors: state.cursors, ...(state.rev !== undefined && { rev: state.rev }) };
    }

    const committed = (args.commit?.length ?? 0) > 0;
    const rev = (state.rev ?? 0) + (committed ? 1 : 0);

    return { cursors: mergedCursors(state.cursors, args), ...(rev > 0 && { rev }) };
};

/** What the owner is told is standing: a source of the routine has been unreadable for the limit, and still is. */
export const standingPrecheckReason = (trigger: Pick<Doc<"triggers">, "precheck" | "precheckUnreadable">): string | undefined =>
    hasStandingUnreadable(trigger) ? UNREADABLE_SOURCE_REASON : undefined;

// ============================================================================
// Procedures (internal)
// ============================================================================

/** Takes the cursors for one run; see the file header. */
export const claimPrecheck = internalMutation
    // repo-rule-disable-next-line unmasked-token-argument -- the claim token of one run (a random id minted per run); it names that claim and opens nothing else
    .input({ expectedRev: v.optional(v.number()), startedAt: v.number(), token: v.string(), triggerId: v.id("triggers") })
    .output(v.boolean())
    .mutation(async ({ args: { expectedRev, startedAt, token, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger) {
            return false;
        }

        // The check may have been switched off since the run read the routine: there is nothing to hold.
        const next =
            trigger.precheck === undefined ? undefined : claimedState(trigger.precheckState, expectedRev, startedAt, ctx.now, trigger.precheckHolder === token);

        if (!next) {
            return false;
        }

        await patchRow(ctx.db, "triggers", trigger, { precheckHolder: token, precheckState: next });

        return true;
    });

/**
 * Settles the run that holds the cursors: commits what it was given (`commit`, a completed run), or only remembers what the
 * model found nothing to do for (`judged`), or neither (a failed or refused run). Always lets go of the claim. A run that
 * no longer holds it (replaced after the horizon) changes nothing. Answers whether the settlement was accepted (`settlementAccepted`):
 * `false` means the routine was edited since the claim, so a verdict the run made must not be acted on.
 */
export const settlePrecheck = internalMutation
    .input({
        advance: v.optional(v.array(vPrecheckCursor)),
        commit: v.optional(v.array(vPrecheckCursor)),
        expectedRev: v.optional(v.number()),
        judged: v.optional(v.array(v.object({ key: v.string(), signature: v.string() }))),
        keys: v.array(v.string()),
        startedAt: v.number(),
        // repo-rule-disable-next-line unmasked-token-argument -- the claim token of one run (a random id minted per run); it names that claim and opens nothing else
        token: v.string(),
        triggerId: v.id("triggers"),
    })
    .output(v.boolean())
    .mutation(async ({ args: { advance, commit, expectedRev, judged, keys, startedAt, token, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger) {
            return false;
        }

        const own = trigger.precheckHolder === token;
        const next = settledState(trigger.precheckState, {
            advance,
            commit,
            ...(expectedRev !== undefined && { expectedRev }),
            judged,
            keys,
            now: ctx.now,
            own,
            startedAt,
        });

        if (next) {
            // The hold is let go of with the state that carries it.
            await patchRow(ctx.db, "triggers", trigger, { precheckHolder: undefined, precheckState: next });
        }

        return settlementAccepted(trigger.precheckState, { ...(expectedRev !== undefined && { expectedRev }), own, startedAt });
    });

/**
 * Writes `SETTLE_LOST_REASON` on the routine after a completed run could not settle its cursors. It touches nothing else, the hold included:
 * the cursors are where they were, which is what the reason says. A reason already shown (a failed run's) is not replaced.
 */
export const recordPrecheckSettleFailure = internalMutation
    .input({ triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args: { triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (trigger?.precheck && trigger.lastError === undefined) {
            await patchRow(ctx.db, "triggers", trigger, { lastError: SETTLE_LOST_REASON });
        }

        return null;
    });

/** Moves thread cursors past rows that held no reply, for a check that skipped. Nothing moves while another run holds the cursors. */
export const advancePrecheck = internalMutation
    .input({ cursors: v.array(vPrecheckCursor), expectedRev: v.optional(v.number()), keys: v.array(v.string()), triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args: { cursors, expectedRev, keys, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);
        const next = trigger && advancedState(trigger.precheckState, { cursors, expectedRev, keys, now: ctx.now });

        if (trigger && next) {
            await patchRow(ctx.db, "triggers", trigger, { precheckState: next });
        }

        return null;
    });

// ============================================================================
// The ports of one run
// ============================================================================

/** The ports `precheckRun` uses for one run of `trigger`: the outside world, the cursors' procedures and the model gate. */
export const precheckPortsFor = (
    ctx: ActionCtx,
    trigger: Pick<Doc<"triggers">, "_id" | "organizationId" | "precheck">,
    userId: string,
    now: number,
): PrecheckPorts => {
    const triggerId = trigger._id;
    const keys = (trigger.precheck?.sources ?? []).map((source) => sourceKey(source));

    return {
        advance: async ({ cursors, expectedRev }) => {
            await ctx.runMutation(internal.triggers.precheck.advancePrecheck, { cursors, expectedRev, keys, triggerId });
        },
        chargeModel: async () => {
            const { ok } = await ctx.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, { identifier: userId, key: PRECHECK_MODEL_LIMIT });

            return ok;
        },
        check: eventCheckContextFor(ctx, userId, now),
        claim: async ({ expectedRev, startedAt, token }) =>
            await ctx.runMutation(internal.triggers.precheck.claimPrecheck, { expectedRev, startedAt, token, triggerId }),
        judge: makeModelJudge(ctx, userId, trigger.organizationId ?? null),
        reportReadability: async ({ at, readable, unreadable }) => {
            await ctx.runMutation(internal.triggers.precheck.recordPrecheckReadability, { at, readable, triggerId, unreadable });
        },
        settleSkip: async ({ advance, expectedRev, judged, startedAt, token }) =>
            await ctx.runMutation(internal.triggers.precheck.settlePrecheck, { advance, expectedRev, judged, keys, startedAt, token, triggerId }),
    };
};

/**
 * Records what a slot saw of the routine's sources (`readabilityState`). At the slot that reaches the limit it writes the reason on the
 * trigger (`lastError`) and tells the owner once; a source that reads again clears its count and, when it is still the reason shown, the
 * reason. The sources are the stored option's, not the caller's: an edit between the look and this write cannot count a source the routine no
 * longer has, or bring back state for a check that was removed. A report made before the latest look at a source (`at`) is ignored, so reports that
 * overlap and arrive out of order cannot undo each other. It touches neither the cursors, their revision nor the claim, and it does not
 * pause the routine: the routine still runs (the owner decides).
 */
export const recordPrecheckReadability = internalMutation
    .input({ at: v.number(), readable: v.array(v.string()), triggerId: v.id("triggers"), unreadable: v.array(v.string()) })
    .output(v.null())
    .mutation(async ({ args: { at, readable, triggerId, unreadable }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger?.precheck) {
            return null;
        }

        const keys = trigger.precheck.sources.map((source) => sourceKey(source));
        const next = readabilityState({ entries: trigger.precheckUnreadable, seen: trigger.precheckSeen }, { at, keys, readable, unreadable });

        if (!next) {
            return null;
        }

        const entries = next.entries.length > 0 ? next.entries : undefined;
        const standing = standingPrecheckReason({ precheck: trigger.precheck, precheckUnreadable: entries });
        // Only the reason this writes is cleared: a real run failure that is shown there stays until a run completes.
        const clears = standing === undefined && trigger.lastError === UNREADABLE_SOURCE_REASON;

        await patchRow(ctx.db, "triggers", trigger, {
            precheckSeen: next.seen,
            precheckUnreadable: entries,
            // An error that is already shown stays (a failed run's, until a run completes): the owner is told by the notice below either way.
            ...(next.crossed && standing !== undefined && trigger.lastError === undefined && { lastError: standing }),
            ...(clears && { lastError: undefined }),
        });

        if (next.crossed) {
            await notifyQuietly(ctx, {
                body: UNREADABLE_SOURCE_REASON,
                dedupeKey: `trigger-source-unreadable:${trigger._id}:${String(next.since)}`,
                link: "/dashboard/settings/chat/triggers",
                outcome: "failure",
                title: trigger.name,
                type: "trigger",
                userId: trigger.userId,
            });
        }

        return null;
    });
