/**
 * Capturing a learned procedure after a run: one queue job per prompt, claimed once on the thread and prompt (a redelivery,
 * a recovery or an approval continuation of the same prompt drafts nothing), checked again in the claim (the opt-ins, the
 * thread still the owner's alone and unlocked, the daily cap, no account erasure), then one utility-model call over the typed
 * words and the tool steps, and one save through `saveLearnedSkill`.
 */
import { generateText } from "ai";
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { readThreadSetting } from "../auth/lib/run-settings";
import { requestedChatRefusal } from "../chat/lib/private-chat";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { threadPolicySpace } from "../chat/lib/policy-space";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { mentionsHealth } from "../memory/evidence";
import { claimFence } from "../lib/claim-once";
import { checkRateLimit } from "../lib/rate-limiter";
import { gatewayFetch } from "../lib/services";
import { getUtilityModel, NoAllowedUtilityModelError } from "../lib/utility-model";
import { withUserSensitiveTerms } from "../chat/lib/sensitive-terms-read";
import { MAX_LENGTH } from "../lib/validators";
import { containsSecret } from "../lib/secret-redaction";
import { DRAFTER_SYSTEM_PROMPT, drafterPrompt, MAX_STEPS_READ, MAX_TYPED_CHARS, parseDraft, toolKind, worthDrafting } from "./learned-capture-logic";
import { saveLearnedSkill } from "./learned";

/** One capture per prompt of a thread, for as long as a redelivery or a later continuation of it could arrive. */
const CAPTURE_SCOPE = "learned-capture";
const CAPTURE_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A stalled gateway call must not hold the job's lane. */
const DRAFT_CALL_TIMEOUT_MS = 60_000;
const DRAFT_MAX_OUTPUT_TOKENS = 1200;

const vToolStep = v.object({ kind: v.string().max(MAX_LENGTH.short), ok: v.boolean() });

const vCaptureArgs = {
    botId: v.optional(v.id("bots")),
    /** The organization the run started in: the space of a thread with none of its own (`policyOrganizationOf`). */
    organizationId: v.optional(v.string()),
    /** The turn carries the privacy marker (`hasPrivacyMarker`, read over the whole turn): nothing is learned from it. */
    private: v.boolean(),
    projectId: v.optional(v.id("projects")),
    promptMessageId: v.id("messages"),
    steps: v.array(vToolStep).max(MAX_STEPS_READ),
    threadId: v.id("threads"),
    /** Only what the person typed (`typedTurnText`): never an attachment, a page, a guest note, a tool result or the reply. Cut to `MAX_TYPED_CHARS` by the caller. */
    typed: v.string().max(MAX_TYPED_CHARS),
    typedSteers: v.number(),
    userId: v.string().max(MAX_LENGTH.id),
};

/** The chat is still one the owner learns from: the rule a requested memory change keeps. */
const chatRefused = async (ctx: Parameters<typeof requestedChatRefusal>[0], threadId: Id<"threads">, userId: string, now: number): Promise<boolean> => {
    const thread = await ctx.db.get("threads", threadId);

    return !thread || (await requestedChatRefusal(ctx, thread, userId, now)) !== undefined;
};

/** Both opt-ins on, the chat still the owner's alone, and the account not being erased. */
const captureAllowed = async (ctx: QueryCtx, threadId: Id<"threads">, userId: string, now: number, startedIn?: string): Promise<boolean> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    const memoryOn = await readThreadSetting(ctx, userId, threadId, startedIn, "memoryEnabled", settings?.memoryEnabled);

    if (settings?.learnedSkillsEnabled !== true || memoryOn !== true) {
        return false;
    }

    // The rule a requested memory change keeps (`requestedChatRefusal`): the owner's own chat alone, unlocked, one a person
    // types into; never shared, public, temporary, a group's, a messenger's, or a chat an agent runs in.
    if (await chatRefused(ctx, threadId, userId, now)) {
        return false;
    }

    return !(await isAccountDeletionUnderway(ctx, userId));
};

/**
 * Takes the capture of one prompt, or says why not. Everything that must hold when the draft is written is checked here, in
 * the transaction that takes the claim: the run is one to draft from, both opt-ins are on, the thread is the owner's alone
 * and unlocked, the account is not being erased, and the day's drafts are not spent (taken here, before the model call).
 */
export const claimLearnedCapture = internalMutation
    .input({ ...vCaptureArgs })
    .output(v.union(v.literal("claimed"), v.literal("skip")))
    .mutation(async ({ args, ctx }) => {
        // A marked-private turn, or one whose typed text holds a secret or names a health condition (a draft holding one is
        // never saved), never reaches a model for this.
        if (
            args.private ||
            !worthDrafting(args.steps, args.typedSteers) ||
            args.typed.trim() === "" ||
            containsSecret(args.typed) ||
            mentionsHealth(args.typed)
        ) {
            return "skip";
        }

        if (!(await captureAllowed(ctx, args.threadId, args.userId, ctx.now, args.organizationId))) {
            return "skip";
        }

        const claimedAt = await claimFence(ctx, CAPTURE_SCOPE, `${args.threadId}:${args.promptMessageId}`, {
            ttlMs: CAPTURE_CLAIM_TTL_MS,
            userId: args.userId,
        });

        if (claimedAt === null) {
            return "skip";
        }

        // The day's drafts, counted before the call: a skipped or failed draft still spends one.
        const budget = await checkRateLimit(ctx, "skills/learnedDraft:free", { key: args.userId });

        return budget.ok ? "claimed" : "skip";
    });

/** The claim's chat, opt-in and erasure checks read again, right before the typed words go to the model. */
export const isCaptureAllowed = internalQuery
    .input({ now: v.number(), organizationId: v.optional(v.string()), threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => await captureAllowed(ctx, args.threadId, args.userId, args.now, args.organizationId));

/** Saves a drafted procedure in the run's scope, through the one write path (which re-reads the opt-ins and the erasure). */
export const saveCapturedProcedure = internalMutation
    .input({
        botId: v.optional(v.id("bots")),
        organizationId: v.optional(v.string()),
        projectId: v.optional(v.id("projects")),
        promptMessageId: v.id("messages"),
        steps: v.string().max(16_000),
        threadId: v.id("threads"),
        title: v.string().max(1000),
        userId: v.string().max(MAX_LENGTH.id),
        whenToUse: v.string().max(2000),
    })
    .output(v.string())
    .mutation(async ({ args, ctx }) => {
        // Checked again: the chat may have been shared, locked or deleted during the model call.
        if (await chatRefused(ctx, args.threadId, args.userId, ctx.now)) {
            return "dropped:chat";
        }

        // A bot in a project keeps the bot's procedure: one scope per row (`saveLearnedSkill`).
        const scope = args.botId ? { botId: args.botId } : args.projectId && { projectId: args.projectId };
        const outcome = await saveLearnedSkill(
            ctx,
            {
                ...scope,
                ...(args.organizationId && { organizationId: args.organizationId }),
                source: { at: ctx.now, messageId: args.promptMessageId, threadId: args.threadId },
                steps: args.steps,
                title: args.title,
                userId: args.userId,
                whenToUse: args.whenToUse,
            },
            ctx.now,
        );

        return outcome.kind === "dropped" ? `dropped:${outcome.reason}` : outcome.kind;
    });

/**
 * The capture job. Logs one count-only event; never the typed text, the steps or the draft.
 */
export const captureLearnedProcedure = internalAction
    .input({ ...vCaptureArgs })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const claim = await ctx.runMutation(internal.skills.learned_capture.claimLearnedCapture, args);

        if (claim !== "claimed") {
            ctx.log.event("skills.learned_capture", { outcome: "skip" });

            return null;
        }

        let text: string;

        try {
            // The draft is JSON read from the text, so a term with quotes is escaped to keep it parseable.
            const model = await withUserSensitiveTerms(
                ctx,
                args.userId,
                await getUtilityModel(gatewayFetch(ctx), {
                    rules: await loadModelFilterRules(ctx, args.userId, await threadPolicySpace(ctx, args.threadId, args.organizationId)),
                    threadId: args.threadId,
                    userId: args.userId,
                }),
                true,
            );

            // The chat may have been locked or shared, or an opt-in turned off, since the claim: then the words are not sent.
            if (
                !(await ctx.runQuery(internal.skills.learned_capture.isCaptureAllowed, {
                    now: Date.now(),
                    ...(args.organizationId && { organizationId: args.organizationId }),
                    threadId: args.threadId,
                    userId: args.userId,
                }))
            ) {
                ctx.log.event("skills.learned_capture", { outcome: "skip" });

                return null;
            }

            const result = await generateText({
                abortSignal: AbortSignal.timeout(DRAFT_CALL_TIMEOUT_MS),
                maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
                // One call per claim: the day's budget counted one.
                maxRetries: 0,
                model,
                // Each kind mapped again here, so no tool name a caller passes reaches the drafter as written.
                prompt: drafterPrompt(
                    args.typed,
                    args.steps.map((step) => {
                        return { kind: toolKind(step.kind), ok: step.ok };
                    }),
                ),
                system: DRAFTER_SYSTEM_PROMPT,
            });

            ({ text } = result);
        } catch (error) {
            // No model the person's rules allow: nothing is drafted, as for any background model call.
            if (error instanceof NoAllowedUtilityModelError) {
                ctx.log.event("skills.learned_capture", { outcome: "no_model" });

                return null;
            }

            throw error;
        }

        const draft = parseDraft(text);

        if (!draft) {
            ctx.log.event("skills.learned_capture", { outcome: "none" });

            return null;
        }

        const saved = await ctx.runMutation(internal.skills.learned_capture.saveCapturedProcedure, {
            ...(args.botId && { botId: args.botId }),
            ...(args.organizationId && { organizationId: args.organizationId }),
            ...(args.projectId && { projectId: args.projectId }),
            promptMessageId: args.promptMessageId,
            steps: draft.steps.slice(0, 16_000),
            threadId: args.threadId,
            title: draft.title.slice(0, 1000),
            userId: args.userId,
            whenToUse: draft.whenToUse.slice(0, 2000),
        });

        ctx.log.event("skills.learned_capture", { outcome: saved, steps: args.steps.length, typedSteers: args.typedSteers });

        return null;
    });
