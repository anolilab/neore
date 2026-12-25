/**
 * "Remember this": the user asks in chat and the model only triggers the save. The fact is worded here, by the extractor
 * in its requested mode (`extract.ts`) over the turn's own typed prompt, and saved through extraction's own gate and
 * write: the typed quote, the privacy marker, secret and health handling, dedup, and `saveMemoryBatch`.
 *
 * Refused unless memory is on, the chat is the user's alone (not shared, public, a group, a messenger conversation, a
 * temporary or locked chat, or a sub-agent's or worker's thread), and the prompt is one the user just sent: a row of
 * another run under it means it was answered before (a regenerate, or a prompt a task or sub-agent wrote).
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { internalAction, internalQuery } from "../_generated/server";
import { policyOrganizationOf } from "../auth/lib/run-settings";
import { typedTextOf } from "../chat/lib/attached-text";
import { type AskedRefusal, type ExtractionOutcome, vAskedRefusal, vRunFact } from "./extract";
import { checkRequestedSource, REMEMBER_SCOPE, type RequestedRefusal, vRequestedRefusal } from "./functions";
import { hasPrivacyMarker } from "./gate";
import type { WithheldReason } from "../chat/lib/person-tools";

/**
 * One request per prompt (`REMEMBER_SCOPE`): a second call for the same message, parallel or later, does not ask again.
 * Held only a few minutes while it runs, so a request whose release never lands frees the prompt by itself; a handled
 * one is held for a day (`markRememberDone`).
 */
const REMEMBER_PENDING_TTL_MS = 5 * 60 * 1000;

export const vRememberStatus = v.union(
    v.literal("saved"),
    v.literal("already_known"),
    v.literal("nothing_asked"),
    v.literal("refused"),
    v.literal("already_requested"),
    v.literal("memory_off"),
    v.literal("not_private"),
    v.literal("not_your_words"),
    v.literal("private_marker"),
    v.literal("unavailable"),
);

export type RememberStatus = Infer<typeof vRememberStatus>;

/**
 * The facts the run wrote, what became of what was asked, why each asked fact not kept was refused when others were, and the
 * refusal that stopped the request after them, if one did.
 */
export type RememberResult = {
    facts: ExtractionOutcome["facts"];
    refused?: AskedRefusal[];
    /** How many facts were written, when their texts are withheld (`facts` is then empty): the chat is no longer the user's alone. */
    savedCount?: number;
    status: RememberStatus;
    stopped?: RequestedRefusal;
    /** Why the facts' texts are withheld, beside `savedCount`. */
    withheldBecause?: WithheldReason;
};

/**
 * What the extractor's run comes to for the tool, and whether the prompt's claim stays: it does when something was written
 * or nothing was asked, so the message is handled and the turn's later extraction leaves its prompt alone. Anything else
 * (the model never asked, a refusal before any write, the evidence gate refusing what was asked) releases it.
 */
export const rememberResultOf = (outcome: ExtractionOutcome): { keepClaim: boolean; result: RememberResult } => {
    if (!outcome.asked) {
        return { keepClaim: false, result: { facts: [], status: "unavailable" } };
    }

    if (outcome.facts.length > 0) {
        // Saved whenever anything new was written, asked or not (each listed fact says which); already known only when every
        // fact found was a row that already held it. Nothing new and nothing asked kept: refused if what was asked was.
        let status: RememberStatus = "saved";

        if (outcome.facts.every((fact) => fact.status === "known")) {
            if (outcome.facts.some((fact) => fact.asked)) {
                status = "already_known";
            } else {
                status = outcome.refusedAsked.length > 0 ? "refused" : "nothing_asked";
            }
        }

        // The claim stays: something was written. What was asked and refused is still told, so the reply names both.
        return {
            keepClaim: true,
            result: {
                facts: outcome.facts,
                ...(outcome.refusedAsked.length > 0 && { refused: outcome.refusedAsked }),
                status,
                ...(outcome.blocked !== undefined && { stopped: outcome.blocked }),
            },
        };
    }

    // Refused only for what was asked: an unasked fact the gate dropped (a quote not in the typed words) is no refusal.
    if (outcome.blocked !== undefined || outcome.refusedAsked.length > 0) {
        return { keepClaim: false, result: { facts: [], status: outcome.blocked ?? "refused" } };
    }

    return { keepClaim: true, result: { facts: [], status: "nothing_asked" } };
};

type SourceArgs = { now: number; organizationId?: string; promptMessageId: string; replyKey?: string; threadId: Id<"threads">; userId: string };

type Source = {
    botId: string | undefined;
    /** The space the chat is in (`policyOrganizationOf`): the organization a fact learned here is filed under, or none. */
    organization: string | null;
    promptAt: number;
    raw: string;
    typed: string;
};

/** The turn's prompt as a source for a remembered fact (`checkRequestedSource`), or why it is none. */
const readSource = async (ctx: Pick<QueryCtx, "db">, { now, ...source }: SourceArgs): Promise<{ reason: RequestedRefusal } | { source: Source }> => {
    const check = await checkRequestedSource(ctx, source, now);

    if ("refused" in check) {
        return { reason: check.refused };
    }

    const { prompt, thread } = check;
    // A deleted bot's scope is not written to: the fact is the user's own then, as a chat with no bot.
    const bot = thread.botId ? await ctx.db.get("bots", thread.botId) : null;
    const typed = typedTextOf(prompt.message as Parameters<typeof typedTextOf>[0]);

    return {
        source: {
            botId: bot?.userId === source.userId ? (thread.botId as string) : undefined,
            organization: policyOrganizationOf(thread, source.organizationId),
            promptAt: prompt._creationTime,
            raw: prompt.text ?? typed,
            typed,
        },
    };
};

const vSourceArgs = {
    // From the action: a query reads no clock of its own.
    now: v.number(),
    organizationId: v.optional(v.string()),
    promptMessageId: v.string(),
    replyKey: v.optional(v.string()),
    threadId: v.id("threads"),
    userId: v.string(),
};

const vSource = v.object({
    botId: v.optional(v.string()),
    organization: v.union(v.string(), v.null()),
    promptAt: v.number(),
    raw: v.string(),
    typed: v.string(),
});

export const readRememberSource = internalQuery
    .input({ ...vSourceArgs })
    .output(v.union(v.object({ reason: vRequestedRefusal }), v.object({ source: vSource })))
    .query(async ({ args, ctx }) => await readSource(ctx, args));

/** Gives the prompt's claim back, trying once more if the first try fails; a claim never given back lapses on its own. */
const release = async (ctx: ActionCtx, claim: { claimedAt: number; key: string; scope: string }): Promise<void> => {
    try {
        await ctx.runMutation(internal.lib.claim_once.releaseKey, claim);
    } catch {
        await ctx.runMutation(internal.lib.claim_once.releaseKey, claim).catch((error: unknown) => {
            console.warn("[memory/remember] The prompt's claim could not be given back; it lapses on its own:", error);
        });
    }
};

/**
 * Marks the prompt handled, trying once more if the first try fails. The rows are written by then, so a failure is logged
 * and never turns the saved result into a failed save: the claim lapses in minutes, and the reply's extraction then finds
 * those rows and confirms them rather than adding them again.
 */
const markDone = async (ctx: ActionCtx, done: { claimedAt: number; promptMessageId: string; userId: string }): Promise<void> => {
    try {
        await ctx.runMutation(internal.memory.functions.markRememberDone, done);
    } catch {
        await ctx.runMutation(internal.memory.functions.markRememberDone, done).catch((error: unknown) => {
            console.warn("[memory/remember] The prompt could not be marked handled; the saved facts stand:", error);
        });
    }
};

/**
 * Releases the chat's dispatch claim of this request's run (keyed by `request`, its prompt claim's `claimedAt`), never
 * another request's; a claim never released lapses on its own.
 */
const releaseDispatch = async (ctx: ActionCtx, dispatch: { promptMessageId: string; request: number; threadId: Id<"threads"> }): Promise<void> => {
    await ctx.runMutation(internal.memory.functions.endRememberDispatch, dispatch).catch((error: unknown) => {
        console.warn("[memory/remember] The chat's dispatch claim could not be released; it lapses on its own:", error);
    });
};

/** Reads the source, takes the prompt's one request, and runs the extractor in its requested mode over the typed prompt. */
export const rememberFactFor = async (
    ctx: ActionCtx,
    { sessionOrganizationUnknown, ...args }: Omit<SourceArgs, "now"> & { sessionOrganizationUnknown?: boolean },
): Promise<RememberResult> => {
    const read = await ctx.runQuery(internal.memory.remember.readRememberSource, { ...args, now: Date.now() });

    if ("reason" in read) {
        return { facts: [], status: read.reason };
    }

    const { botId, organization, promptAt, raw, typed } = read.source;

    // Nothing is saved and the prompt is not claimed, so the user can ask again, when the fact has no organization to be filed under:
    // the run's cannot be told and the chat names none (it would be filed as the person's own), or the person no longer belongs to it
    // (nothing could read the fact).
    const member =
        organization === null
            ? null
            : await ctx.runQuery(internal.memory.functions.getMemoryOrganization, { organizationId: organization, userId: args.userId }).catch(() => null);

    if (organization === null ? sessionOrganizationUnknown === true : member === null) {
        return { facts: [], status: "unavailable" };
    }

    // The marker opts the whole message out, wherever it sits in it.
    if (hasPrivacyMarker(raw)) {
        return { facts: [], status: "private_marker" };
    }

    if (typed.trim() === "") {
        return { facts: [], status: "not_your_words" };
    }

    const claim = { key: args.promptMessageId, scope: REMEMBER_SCOPE };

    const claimedAt = await ctx.runMutation(internal.lib.claim_once.claimKeyFenced, { ...claim, ttlMs: REMEMBER_PENDING_TTL_MS, userId: args.userId });

    if (claimedAt === null) {
        return { facts: [], status: "already_requested" };
    }

    let outcome: ExtractionOutcome;

    try {
        try {
            outcome = await ctx.runAction(internal.memory.extract.extractMemories, {
                assistantResponse: "",
                botId,
                messageAt: promptAt,
                ...(args.organizationId && { organizationId: args.organizationId }),
                ...(sessionOrganizationUnknown === true && { sessionOrganizationUnknown }),
                promptAt,
                promptMessageId: args.promptMessageId,
                quotablePrompt: typed,
                rememberRequest: claimedAt,
                replyKey: args.replyKey,
                requested: true,
                threadId: args.threadId,
                userId: args.userId,
                userMessage: raw,
            });
        } finally {
            // Whatever ended the run, its dispatch claim goes first, before the prompt's claim is given back below.
            await releaseDispatch(ctx, { promptMessageId: args.promptMessageId, request: claimedAt, threadId: args.threadId });
        }
    } catch (error) {
        await release(ctx, { ...claim, claimedAt });

        throw error;
    }

    const { keepClaim, result } = rememberResultOf(outcome);

    // Handled, so the reply's own extraction leaves the prompt alone; or given back, so it reads the prompt as usual.
    await (keepClaim ? markDone(ctx, { claimedAt, promptMessageId: args.promptMessageId, userId: args.userId }) : release(ctx, { ...claim, claimedAt }));

    return result;
};

/** The `remember` tool's save, run on the user's own shard. */
export const rememberFact = internalAction
    .input({
        organizationId: v.optional(v.string()),
        promptMessageId: v.string(),
        replyKey: v.optional(v.string()),
        /** The run could not confirm its session's organization (`setRunSessionOrganizationUnknown`). */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .output(
        v.object({ facts: v.array(vRunFact), refused: v.optional(v.array(vAskedRefusal)), status: vRememberStatus, stopped: v.optional(vRequestedRefusal) }),
    )
    .action(async ({ args, ctx }) => await rememberFactFor(ctx, args));
