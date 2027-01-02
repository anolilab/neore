/**
 * Trigger Execution Action
 *
 * Internal action that fires a trigger: runs the configured agent headlessly
 * in a new thread (`runHeadlessAgent` — text only, with memory) and logs the
 * execution.
 */
import { LunoraError, v } from "lunorash/server";

import { parseCustomModelId } from "@neore/ai/models";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { SANDBOX_TOOLS } from "../chat/lib/tool-builder";
import { AgentRunError, readableRunError } from "../chat/lib/agent-run";
import { agentPromptText } from "../chat/lib/agent-prompt";
import { runHeadlessAgent } from "../chat/lib/headless-run";
import { MAX_LENGTH } from "../lib/validators";
import { toUserFacingError } from "../chat/lib/user-facing-error";
import { STALE_DELIVERY } from "./computer";
import { sendToComputer } from "./computer-start";
import { isLeftOrganizationRefusal, isModelUnavailableRefusal, PERMANENT_RUN_ERRORS, USER_FIXABLE_RUN_ERRORS } from "./failure-streak";
import { releaseRetryDelayMs } from "../lib/claim-once";
import { filterTextOf } from "./filters";
import { eventInputMessage } from "./event-sources";
import { chainSourceKey } from "../sub-agents/logic";
import type { PrecheckCursor } from "./validators";
import { startTriggeredWorkflow, workflowRefusal } from "./workflow-target";
import { eventCheckContextFor } from "./events";
import type { PrecheckDecision, PrecheckPart } from "./precheck";
import { isPrechecked, precheckPortsFor, precheckRun, reviewPrecheckInput, settleWithRetry } from "./precheck";
import { canBeQuiet, isQuietRunSkipped, TRIGGER_THREAD_TAG } from "./quiet";
import { MAX_PAYLOAD_LENGTH, randomFrameId, renderWebhookPrompt, sliceUnits } from "./webhook-template";

/** Waits before the admission transaction is tried again after it threw: it is all-or-nothing, so a retry cannot charge twice. */
const ADMISSION_RETRY_DELAYS_MS = [100, 400];

/** The most of a run's prompt the run log keeps; the run itself gets the whole prompt. */
const MAX_LOGGED_PROMPT_LENGTH = 2000;

/**
 * The text a run logs: what the agent is given (`agentPromptText`), capped. A refused prompt never reaches the agent, so it
 * logs nothing. Ordinary whitespace is a prompt the agent accepts, so it is logged.
 */
export const promptForLog = (input: string): string | undefined => {
    const agentInput = agentPromptText(input);

    return agentInput === undefined ? undefined : sliceUnits(agentInput, MAX_LOGGED_PROMPT_LENGTH);
};

const RELEASE_DEFERRED_NOTE = "Giving this delivery back failed; a retry is scheduled, and a redelivery is refused as a duplicate until it succeeds.";

const RELEASE_LOST_NOTE =
    "Giving this delivery back failed and no retry could be scheduled; a redelivery is refused as a duplicate until it is released by hand.";

/** A run error only the owner's settings can cure; it repeats until they do, so it counts toward pausing the trigger. */
export const isUserFixableRunError = (error: unknown): error is AgentRunError => error instanceof AgentRunError && USER_FIXABLE_RUN_ERRORS.has(error.kind);

export const executeTrigger = internalAction
    .input({
        // The webhook delivery's replay claim, given back if the delivery ends before its admission (a permanent one also later). A manual run has none.
        // `claimedAt` fences the release: the run may start after the claim expired and a redelivery took the key.
        claim: v.optional(v.object({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.key), scope: v.string().max(MAX_LENGTH.short) })),
        // `triggers.computerFrom` as the delivery was accepted: once it is another, nothing of before starts on the person's computer (`computer-start.ts`).
        computerFrom: v.optional(v.number()),
        // A run held through a pause with a cut payload: its filters ran on the whole body at the delivery (`held-runs.ts`).
        filtersChecked: v.optional(v.boolean()),
        // The firing of an event trigger that started this run (`eventState.firedAt`): a moment in time is switched off by its own firing's run only.
        firing: v.optional(v.number()),
        // A manual test run ("Run now") fires a disabled trigger too.
        ignoreDisabled: v.optional(v.boolean()),
        // The webhook body was not valid UTF-8, so `payload` is its lossy decode and filters see an empty body.
        invalidUtf8: v.optional(v.boolean()),
        // A manual run ("Run now"): the user is waiting for a chat, so a quiet routine is not skipped.
        manual: v.optional(v.boolean()),
        payload: v.optional(v.string()), // Webhook payload or scheduled input
        // The claim is permanent (`gitlab-token`, `native`): every way this delivery ends without a run gives it back, so a redelivery can run.
        releaseUnlessRun: v.optional(v.boolean()),
        // The payload holds the text of other people's mail (a mail watcher's firing): the run log keeps no copy of it.
        sensitive: v.optional(v.boolean()),
        triggerId: v.id("triggers"),
        // A webhook delivery's prompt, rendered in `http.ts` from the Input Template, its headers and its query.
        webhookPrompt: v.optional(v.string().max(MAX_LENGTH.text)),
    })
    .action(async ({ args, ctx }) => {
        const { claim, filtersChecked, firing, ignoreDisabled, invalidUtf8, manual, payload, releaseUnlessRun, sensitive, triggerId, webhookPrompt } = args;

        /**
         * Gives the claim back (admission refusals do their own, inside their transaction). For a permanent one a release
         * that fails is NOT dropped: the claim lasts years, so a lost release would refuse every redelivery of
         * work that never ran. It is rescheduled with backoff (`retryReleaseKey`); if even that cannot be
         * scheduled, the error escapes and fails the job. Returns a note for the execution log when a retry was needed.
         * A short-lived one goes back only until the delivery was charged or refused (`admitRun`), and there a failure is logged: it lapses by itself.
         */
        const giveBack = async (): Promise<string | undefined> => {
            if (!claim) {
                return undefined;
            }

            try {
                await ctx.runMutation(internal.lib.claim_once.releaseKey, { ...claim, ...(!releaseUnlessRun && { runOf: "" }) });

                return undefined;
            } catch (error) {
                if (!releaseUnlessRun) {
                    console.error(`[Triggers] Could not release the replay claim of trigger ${triggerId}:`, error);

                    return undefined;
                }

                console.error(`[Triggers] Could not release the replay claim of trigger ${triggerId}; retrying:`, error);
                await ctx.scheduler.runAfter(releaseRetryDelayMs(1), internal.lib.claim_once.retryReleaseKey, { ...claim, attempt: 1 });

                return RELEASE_DEFERRED_NOTE;
            }
        };

        // The quiet window this run took (see `windowStart`), and the `lastTriggeredAt` it replaced.
        let reservedWindow: { expected: number | undefined } | undefined;

        /**
         * Gives the quiet window back: a run that posted nothing leaves its activity for the next one. A release that
         * fails is not dropped, or the window stays moved past activity nobody reported: it is scheduled again, which is safe
         * because the release is idempotent and only ever moves the window back.
         */
        const releaseWindow = async (): Promise<void> => {
            if (!reservedWindow) {
                return;
            }

            const window = { ...reservedWindow, triggerId };

            reservedWindow = undefined;

            await ctx.runMutation(internal.triggers.functions.releaseQuietWindow, window).catch(async (error: unknown) => {
                console.error(`[Triggers] Could not give back the quiet window of trigger ${triggerId}; retrying:`, error);
                await ctx.scheduler.runAfter(releaseRetryDelayMs(1), internal.triggers.functions.releaseQuietWindow, window);
            });
        };

        /**
         * The run of this firing will not happen: lets go of what the firing holds (a mail watcher's hold of its messages, the queue's mark).
         * A manual test run says nothing about a firing, which may still be on its way: it carries none. A moment in time fires once and
         * this delivery is never re-run: leaving it on would hold its slot for good.
         */
        const releaseFiring = async (why: string): Promise<void> => {
            if (firing !== undefined) {
                await ctx
                    .runMutation(internal.triggers.functions.switchOffConsumedMoment, { firing, triggerId })
                    .catch((error: unknown) => console.error(`[Triggers] Could not let go of the firing of trigger ${triggerId} after its run ${why}:`, error));
            }
        };

        // The check-first cursors this run holds (`precheck.ts`).
        let precheckHold: { cursors: PrecheckCursor[]; keys: string[]; rev: number | undefined; startedAt: number; token: string } | undefined;

        /**
         * Lets go of the cursors this run holds, in the `finally` that ends the run: a completed run commits what it was given, any
         * other end commits nothing, so a failed run reads the same window again. The settlement is idempotent and tried again a few
         * times (`settleWithRetry`). When a COMPLETED run still cannot save it, the hold stays as it is (it lapses on its own, `PRECHECK_IN_FLIGHT_HORIZON_MS`)
         * and the routine says so (`SETTLE_LOST_REASON`): the next slot after that may report the same change again, which the owner can see.
         */
        const settlePrecheckHold = async (completed: boolean): Promise<void> => {
            if (!precheckHold) {
                return;
            }

            const hold = precheckHold;
            const settled = await settleWithRetry(
                async () =>
                    await ctx.runMutation(internal.triggers.precheck.settlePrecheck, {
                        ...(completed && { commit: hold.cursors }),
                        expectedRev: hold.rev,
                        keys: hold.keys,
                        startedAt: hold.startedAt,
                        token: hold.token,
                        triggerId,
                    }),
                async (ms) => {
                    await new Promise<void>((resolve) => {
                        setTimeout(resolve, ms);
                    });
                },
            );

            if (settled) {
                precheckHold = undefined;

                return;
            }

            if (completed) {
                await ctx
                    .runMutation(internal.triggers.precheck.recordPrecheckSettleFailure, { triggerId })
                    .catch((error: unknown) => console.error(`[Triggers] Could not record that trigger ${triggerId} could not save its check cursors:`, error));
            }
        };

        /**
         * A failure before the agent starts means the delivery never ran: give its claim back and let the failure surface.
         * `mayBeKept`: the work can have kept the run for later and only its answer was lost, so a claim that lapses by itself is left to.
         */
        const beforeRun = async <T>(work: () => Promise<T>, { mayBeKept = false } = {}): Promise<T> => {
            try {
                return await work();
            } catch (error) {
                // Its mail is let go, not kept: the job's own claim is completed even when this throws (`runJobOnce`), so nothing redelivers the run,
                // and a hold kept for a delivery that never comes would only keep the mail from the next check until it lapses.
                await releaseFiring("failed to start");

                try {
                    await releaseWindow();
                } finally {
                    if (!mayBeKept || releaseUnlessRun) {
                        await giveBack();
                    }
                }

                throw error;
            }
        };

        // 1. Fetch trigger config
        const trigger = await beforeRun(async () => await ctx.runQuery(internal.triggers.functions.getTriggerInternal, { triggerId }));

        if (!trigger) {
            console.error(`[Triggers] Trigger ${triggerId} not found`);
            await giveBack();

            return;
        }

        if (trigger.enabled !== true && ignoreDisabled !== true) {
            console.warn(`[Triggers] Trigger ${triggerId} is disabled, skipping`);

            await releaseFiring("was skipped because the trigger is off");

            const note = await giveBack();

            // Nothing else records this delivery, so a release that needed a retry goes in the history.
            if (note) {
                const executionId = await ctx.runMutation(internal.triggers.functions.createExecution, { payload, triggerId });

                if (executionId === null) {
                    return;
                }

                await ctx.runMutation(internal.triggers.functions.updateExecution, {
                    error: `Skipped: the trigger is disabled. ${note}`,
                    executionId,
                    status: "failed",
                });
            }

            return;
        }

        const { userId } = trigger;

        // Paused: a webhook delivery, and a run already queued, are kept and run once when the pause ends (`held-runs.ts`).
        // Schedule slots and watcher checks that fall inside it are not queued at all (`schedule.ts`, `events.ts`).
        const held = await beforeRun(
            async () => await ctx.runQuery(internal.chat.pause_scope.pauseScopeForSend, { ...(trigger.botId && { botId: trigger.botId }), userId }),
        );

        // A suspended owner's run that a pause would have kept: admission refuses it, and nothing before admission looks at it.
        let isSuspended = false;

        if (held?.scope !== undefined) {
            const kept = await beforeRun(async () => await ctx.runMutation(internal.triggers.held_runs.holdTriggerRun, { args, triggerId }), {
                mayBeKept: true,
            });

            if (kept === "dropped") {
                await releaseFiring("was not kept through a pause");
            }

            if (kept !== "suspended") {
                return;
            }

            isSuspended = true;
        }

        // Accepted for an agent on the person's computer, and the trigger was given back to one of ours since, or the other way round.
        if (trigger.type === "webhook" && args.computerFrom !== trigger.computerFrom) {
            await ctx.runMutation(internal.triggers.functions.recordFilteredExecution, { reason: STALE_DELIVERY, triggerId });
            await giveBack();

            return;
        }

        // A bot routine runs on the bot's model, with the bot's instructions ahead of the routine's own.
        const { botId } = trigger;
        const bot = botId ? await beforeRun(async () => await ctx.runQuery(internal.bots.functions.getBotForRun, { botId, userId })) : null;

        // 1b. A quiet routine skips a run with nothing to report, before any row, thread or charge is written.
        // The skip is recorded in the history (collapsed to one row, as a webhook filter miss is). A failed check posts as usual.
        // The bot must still exist: a routine whose bot was deleted keeps its flag but runs as a plain one.
        // Only a scheduled routine can be quiet, so the skip never holds a replay claim to give back.
        // The next quiet window starts here, before the snapshot is read: anything after that read is not in this run's
        // snapshot, so the window must reach back to it. Counting an event twice is harmless; missing one is not.
        // A run that passes the check takes the window before it writes anything, so an overlapping run (the next slot
        // starts while this one is still working) cannot post the same activity again.
        const takesWindow =
            !isSuspended && manual !== true && trigger.quietWhenEmpty === true && canBeQuiet({ botId: bot ? botId : undefined, type: trigger.type });
        const windowStart = Date.now();
        const skipped =
            !isSuspended &&
            (await isQuietRunSkipped(
                { ...trigger, botId: bot ? botId : undefined },
                (since) => ctx.runQuery(internal.triggers.quiet_inputs.loadQuietSnapshot, { since, userId }),
                { manual: manual === true },
            ).catch((error: unknown) => {
                console.error(`[Triggers] Quiet check failed for ${triggerId}, posting the run:`, error);

                return false;
            }));

        if (skipped) {
            await ctx.runMutation(internal.triggers.functions.recordFilteredExecution, { firing, reason: "Nothing to report", triggerId });

            return;
        }

        // 1c. A routine that checks first looks at its sources and runs only for what changed (`precheck.ts`). A skip is
        // recorded like a quiet one: no thread, no notification, no charge. A check that fails runs the routine as it always did.
        // A manual "Run now" is never checked. The run takes the cursors here and settles them when it ends.
        let precheckInput: string | undefined;
        let precheckParts: PrecheckPart[] | undefined;
        let precheckUnreadable = false;

        if (!isSuspended && isPrechecked(trigger, manual === true)) {
            const now = Date.now();
            const decision = await precheckRun(
                precheckPortsFor(ctx, trigger, userId, now),
                trigger,
                // What the model gate judges against: the instructions the agent is given, the bot's included.
                [bot?.instructions, trigger.systemPrompt, trigger.inputTemplate].filter(Boolean).join("\n\n"),
                now,
            ).catch((error: unknown): PrecheckDecision => {
                console.error(`[Triggers] Check-first failed for ${triggerId}, running the routine:`, error);

                return { run: true };
            });

            if (!decision.run) {
                await ctx.runMutation(internal.triggers.functions.recordFilteredExecution, { firing, reason: decision.reason.slice(0, 500), triggerId });

                return;
            }

            precheckHold = decision.claim;
            precheckInput = decision.input;
            precheckParts = decision.parts;
            precheckUnreadable = decision.unreadable === true;
        }

        // Whether the run completed, which is what lets it commit the cursors it holds.
        let precheckCompleted = false;

        try {
            const { DEFAULT_CHAT_MODEL } = await import("@neore/ai/constants");
            const model = bot?.model || trigger.model || DEFAULT_CHAT_MODEL;
            const systemPrompt = [bot?.instructions, trigger.systemPrompt].filter(Boolean).join("\n\n") || undefined;
            const triggerType = trigger.type;

            if (takesWindow) {
                const expected = trigger.lastTriggeredAt;
                const reserved = await beforeRun(
                    async () => await ctx.runMutation(internal.triggers.functions.reserveQuietWindow, { expected, triggerId, windowStart }),
                );

                if (!reserved) {
                    await ctx.runMutation(internal.triggers.functions.recordFilteredExecution, {
                        firing,
                        reason: "Another run is reporting this activity",
                        triggerId,
                    });

                    return;
                }

                reservedWindow = { expected };
            }

            // 2. Create execution log entry
            const executionId = await beforeRun(
                async () =>
                    await ctx.runMutation(internal.triggers.functions.createExecution, {
                        firing,
                        payload,
                        ...(sensitive === true && { sensitive }),
                        triggerId,
                    }),
            );

            // The trigger was deleted since it was read: no run row exists, so nothing is left to settle but the holds this call took.
            if (executionId === null) {
                console.warn(`[Triggers] Trigger ${triggerId} was deleted before its run was recorded, skipping`);
                await releaseFiring("was skipped because the trigger was deleted");
                await giveBack();
                await releaseWindow();

                return;
            }

            // An agent on the person's own computer works on it: judged, charged and sent there in one transaction, or left waiting for that computer.
            if (trigger.computerAgent) {
                await sendToComputer(ctx, {
                    claim,
                    computerFrom: args.computerFrom,
                    executionId,
                    filterPayload: ignoreDisabled !== true && filtersChecked !== true ? filterTextOf(payload, invalidUtf8) : undefined,
                    ...(manual === true && { manual }),
                    releaseUnlessRun,
                });

                return;
            }

            // The window boundary this run leaves behind: the time taken before its quiet snapshot was read (see `windowStart`).
            let runStartedAt: number | undefined;

            // Whether the run created its thread. Only then did it post anything, so only then does it move the window:
            // a run refused at admission or failed before a thread existed leaves its activity for the next run to report.
            // Assigned from a callback, which the compiler does not follow: without the widening it reads the flag as always false.
            let threadCreated = false as boolean;

            // The prompt the run was given, for the run log. Set once the input is built; a run that fails before that logs none.
            let loggedPrompt: string | undefined;
            // Whether the prompt quoted a thread's text, for the export (`quotesThread`). Unset for a run that checked no thread, which the export judges by the routine.
            let quotedThread: boolean | undefined;
            let runThreadId: string | undefined;
            let started = false;

            try {
                // 2b. Charge the run before any paid call. A refused run is recorded as a
                // failed execution, so the user sees why it did not happen. Inside the try,
                // so an admission error reaches the failure handler below instead of
                // leaving the execution running.
                // A webhook delivery (not a manual "Run now") has its filters checked again at admission,
                // because the owner may have saved stricter ones since the webhook handler evaluated them.
                // A transient failure of the admission transaction (it commits whole or not at all) is tried again after a short wait
                // rather than failing a delivery the sender was already told was accepted.
                const admission = {
                    claim,
                    executionId,
                    filterPayload:
                        triggerType === "webhook" && ignoreDisabled !== true && filtersChecked !== true ? filterTextOf(payload, invalidUtf8) : undefined,
                    releaseUnlessRun,
                    requireEnabled: ignoreDisabled !== true,
                    triggerId,
                };
                const admit = async () => await ctx.runMutation(internal.triggers.functions.admitTriggerRun, admission);
                let refusal: Awaited<ReturnType<typeof admit>>;

                for (let attempt = 0; ; attempt += 1) {
                    try {
                        refusal = await admit();

                        break;
                    } catch (error) {
                        if (attempt >= ADMISSION_RETRY_DELAYS_MS.length) {
                            throw error;
                        }

                        console.error(`[Triggers] Admission of trigger ${triggerId} failed (attempt ${String(attempt + 1)}); retrying:`, error);
                        await new Promise<void>((resolve) => {
                            setTimeout(resolve, ADMISSION_RETRY_DELAYS_MS[attempt]);
                        });
                    }
                }

                if (refusal !== null && typeof refusal === "object") {
                    // Recorded as filtered and not charged; the running row was replaced.
                    // The reason quotes the configured filter value (an address, a token), so it stays in the owner's execution history, not the log.
                    // A trigger paused since the check ("skipped") left no row at all and sends nothing.
                    // A delivery another delivery already holds the claim of ("duplicate") ran, or will run, under that one: nothing is recorded or charged.
                    let why = `delivery no longer matches its filters`;

                    if ("skipped" in refusal) {
                        why = refusal.skipped === "duplicate" ? "delivery is held by another delivery" : "was paused before admission";
                    }

                    console.info(`[Triggers] Trigger ${triggerId} ${why}, skipping`);

                    // A delivery another delivery holds ran, or will run, under that one: its firing is still going. Any other skip ends this firing.
                    if ("skipped" in refusal && refusal.skipped !== "duplicate") {
                        await releaseFiring("was skipped before admission");
                    }

                    await releaseWindow();

                    return;
                }

                if (refusal) {
                    const leftOrganization = isLeftOrganizationRefusal(refusal);

                    await ctx.runMutation(internal.triggers.functions.updateExecution, {
                        error: refusal,
                        executionId,
                        isDelivery: triggerType === "webhook" && manual !== true,
                        ...(leftOrganization && { permanent: true }),
                        status: "failed",
                        userFixable: leftOrganization || isModelUnavailableRefusal(refusal),
                    });

                    // A permanent refusal also names its cause on the trigger, in the settlement's own write (`updateExecution`).

                    await releaseWindow();

                    return;
                }

                if (trigger.workflow) {
                    try {
                        const workflowExecutionId = await startTriggeredWorkflow(ctx, { ...trigger, workflow: trigger.workflow }, payload);

                        started = true;
                        await ctx.runMutation(internal.triggers.functions.updateExecution, { executionId, status: "completed", workflowExecutionId });
                        await ctx.runMutation(internal.triggers.functions.updateTriggerStats, { lastTriggeredAt: windowStart, triggerId });
                    } catch (error) {
                        const refused = started ? undefined : workflowRefusal(error);

                        if (refused === undefined) {
                            throw error;
                        }

                        // Anything but a full queue or a closed account is the owner's to fix, in the workflow or in the trigger's inputs: a redelivery would be refused the same way.
                        const note = refused.isPassing ? await giveBack() : undefined;
                        const reason = [refused.reason, note].filter(Boolean).join(" ");

                        await ctx.runMutation(internal.triggers.functions.updateExecution, {
                            error: reason,
                            executionId,
                            status: "failed",
                            userFixable: !refused.isPassing,
                        });
                        await ctx.runMutation(internal.triggers.functions.updateTriggerStats, {
                            error: reason.slice(0, 500),
                            lastTriggeredAt: windowStart,
                            triggerId,
                        });
                    }

                    return;
                }

                // 3. Build the input message
                let inputMessage = "";

                // Truncate the external payload to prevent prompt stuffing. A webhook's prompt is framed by the renderer.
                const sanitizedPayload = payload ? payload.slice(0, MAX_PAYLOAD_LENGTH) : undefined;

                if (triggerType === "schedule") {
                    // The template as it is NOW for a run the clock started (the check judged it as it is now, and the cursor commits for what the agent
                    // processed): the payload queued with it is the template as it was then. It is cut where that payload always was, however long the
                    // template may be saved. A manual test run may pass its own input.
                    inputMessage =
                        (manual === true ? sanitizedPayload : undefined) ||
                        trigger.inputTemplate?.slice(0, MAX_PAYLOAD_LENGTH) ||
                        "You have been triggered on schedule. Please perform your configured task.";
                } else if (triggerType === "event") {
                    // The watcher's own text saying what fired (`buildEventPayload`), then the owner's instruction.
                    inputMessage = eventInputMessage(sanitizedPayload, trigger.inputTemplate);
                } else if (triggerType === "webhook" && (webhookPrompt !== undefined || payload || trigger.inputTemplate)) {
                    // Rendered at the delivery (`http.ts`), where the headers and the query are. A manual test run has only its body.
                    const rendered =
                        webhookPrompt ?? renderWebhookPrompt(trigger.inputTemplate, { body: payload ?? "", headers: {}, query: {} }, randomFrameId());

                    if (rendered === undefined) {
                        throw new LunoraError("UNPROCESSABLE", "The payload cannot be rendered into the trigger's Input Template.");
                    }

                    inputMessage = rendered;
                } else {
                    inputMessage = sanitizedPayload || "Trigger activated.";
                }

                // What the routine's check saw, as data, ahead of its own instruction.
                // What the check saw is told to the run only after the owner's access to each thread is read again, now: the run waited for admission
                // and made its thread since the check read it. A thread's text that can no longer be read is left out, and its cursor is not committed.
                if (precheckParts) {
                    const reviewed = await reviewPrecheckInput(eventCheckContextFor(ctx, userId, Date.now()), precheckParts, precheckUnreadable);

                    precheckInput = reviewed.input;
                    quotedThread = precheckParts.some((part) => part.threadId !== undefined && !reviewed.droppedKeys.includes(part.key));

                    if (precheckHold && reviewed.droppedKeys.length > 0) {
                        precheckHold = { ...precheckHold, cursors: precheckHold.cursors.filter((cursor) => !reviewed.droppedKeys.includes(cursor.key)) };
                    }
                }

                if (precheckInput) {
                    inputMessage = [precheckInput, inputMessage].join("\n\n");
                }

                loggedPrompt = promptForLog(inputMessage);

                // 4. Run the agent in a new thread (auto-continue: up to 25 steps)
                // A scheduled bot routine may use the bot's shell and file tools, and only those.
                // Headless runs drop `ask` tools, so each one still needs the owner's `auto` setting.
                // A bot with its computer off gets no computer here: the sandbox lookup would fall back to a throwaway one.
                const useComputer =
                    bot?.computerEnabled === true && trigger.botComputer === true && trigger.type === "schedule" && trigger.precheck === undefined;

                runStartedAt = windowStart;

                const { text: responseText, threadId } = await runHeadlessAgent(ctx, {
                    botId: bot ? trigger.botId : undefined,
                    chainSource: chainSourceKey("trigger", triggerId),
                    feature: "trigger",
                    // Memories are read into the run, never written from it. A webhook or event run's prompt is an outside payload,
                    // and a schedule run's is a saved instruction (or a manual test input), none of it the owner's words in a chat.
                    learn: false,
                    // What a coding agent on a computer set up is told nothing of the person's: its text can be shaped by files anyone wrote.
                    memory: trigger.fromComputer !== true,
                    model,
                    onGenerationStart: () => {
                        started = true;
                    },
                    onThread: (id) => {
                        threadCreated = true;
                        // Kept for a failure below: its run log links the thread, and the prompt is hidden while that thread is locked.
                        runThreadId = id;
                    },
                    organizationId: trigger.organizationId ?? null,
                    origin: "trigger",
                    personalization: trigger.fromComputer === true ? "none" : "full",
                    prompt: inputMessage,
                    ...(trigger.byKey && { promptAuthor: "key" as const }),
                    system: systemPrompt,
                    thread: { tags: [TRIGGER_THREAD_TAG], title: `Trigger: ${trigger.name}` },
                    toolAllowlist: useComputer ? SANDBOX_TOOLS : undefined,
                    tools: useComputer ? "headless" : "none",
                    userId,
                });

                // 5. Update execution as completed
                await ctx.runMutation(internal.triggers.functions.updateExecution, {
                    executionId,
                    prompt: loggedPrompt,
                    ...(quotedThread !== undefined && { quotesThread: quotedThread }),
                    status: "completed",
                    threadId,
                });

                // 5b. The run read what its check saw: only now may the cursors move (`settlePrecheckHold`).
                precheckCompleted = true;

                // 6. Update trigger stats
                // The run is already settled and the owner told: a bookkeeping failure here must not relabel it as failed.
                try {
                    // A run that took the window already moved it to this start, and must not move it again past a give-back.
                    await ctx.runMutation(internal.triggers.functions.updateTriggerStats, {
                        lastTriggeredAt: takesWindow ? undefined : runStartedAt,
                        triggerId,
                    });
                } catch (statsError) {
                    console.error(`[Triggers] Trigger ${trigger.name} completed, but its stats were not updated:`, statsError);
                }

                console.info(`[Triggers] Trigger ${trigger.name} executed successfully. Thread: ${threadId}, Response length: ${responseText.length}`);
            } catch (error) {
                const userFixable = isUserFixableRunError(error);
                // The owner reads this in the trigger history; the raw error is logged only.
                // A run's own refusal carries a message written for the owner, whether or not it counts toward pausing the trigger.
                // A custom model's other failures are the owner's endpoint to fix, so they are worded that way.
                const errorMessage =
                    readableRunError(error) ?? (userFixable ? error.message : toUserFacingError(error, { customEndpoint: parseCustomModelId(model) !== null }));

                console.error(`[Triggers] Trigger ${trigger.name} failed:`, error);

                // Admission or the setup before the model was asked threw: the delivery never ran. It has its failed run in the history all the same,
                // so a claim that lapses by itself is kept: each redelivery would write another.
                let note: string | undefined;
                let releaseError: unknown;

                if (!started && releaseUnlessRun) {
                    try {
                        note = await giveBack();
                    } catch (error_) {
                        // The release failed AND no retry could be scheduled. The execution is still closed and shown to the
                        // owner below; the error is then rethrown so the job fails loudly instead of leaving the claim silently.
                        releaseError = error_;
                        note = RELEASE_LOST_NOTE;
                    }
                }

                if (!threadCreated) {
                    try {
                        await releaseWindow();
                    } catch (error_) {
                        releaseError ??= error_;
                    }
                }

                // Update execution as failed
                await ctx.runMutation(internal.triggers.functions.updateExecution, {
                    error: [errorMessage, note].filter(Boolean).join(" ").slice(0, 2000),
                    executionId,
                    ...(userFixable && PERMANENT_RUN_ERRORS.has(error.kind) && { permanent: true }),
                    prompt: loggedPrompt,
                    ...(quotedThread !== undefined && { quotesThread: quotedThread }),
                    status: "failed",
                    threadId: runThreadId,
                    userFixable,
                });

                // Update trigger stats with error. Only a quiet routine reads `lastTriggeredAt` as its window, so only it keeps
                // the old value when the run posted nothing; any other routine still shows when it last ran.
                const windowRoutine = trigger.quietWhenEmpty === true && canBeQuiet({ botId: bot ? botId : undefined, type: triggerType });

                await ctx.runMutation(internal.triggers.functions.updateTriggerStats, {
                    error: errorMessage.slice(0, 500),
                    ...(!takesWindow && (threadCreated || !windowRoutine) && { lastTriggeredAt: threadCreated ? runStartedAt : Date.now() }),
                    triggerId,
                });

                if (releaseError !== undefined) {
                    throw releaseError;
                }
            }
        } finally {
            await settlePrecheckHold(precheckCompleted);
        }
    });

export default executeTrigger;
