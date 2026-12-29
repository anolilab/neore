/**
 * A chat's title written by the owner's own local model (`userSettings.backgroundModel`), on their computer. The app asks here whether
 * a chat needs one and for the text to title it from, asks the model itself, and brings the title back. No cloud model reads the
 * prompt: `writeGeneratedTitle` (`chat/functions.ts`) stands back for the same setting.
 */
import { DEFAULT_THREAD_TITLE } from "@neore/ai/constants";
import { stripHiddenText } from "@neore/ai/utils";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx as MutationContext, QueryCtx as QueryContext } from "../_generated/server";
import { markOthersWords } from "../agent/others-words";
import { requireOwnedThread } from "../agent/thread-read-access";
import { asTitle, closedToTitles, titlePromptIn, writeTitleIfUnchanged } from "../agent/thread-title";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { authMutation, authQuery, internalMutation, rateLimit } from "../lib/crpc";
import { sha256Hex } from "../lib/crypto";
import { MAX_LENGTH } from "../lib/validators";
import { capTitlePrompt } from "./lib/first-user-prompt";
import { deriveLocalThreadTitle } from "./lib/local-turn";
import { spellsOwnTerm } from "./sensitive-terms-store";

/** A title as it is stored: on one line, without characters that do not show. */
const cleanTitle = (title: string): string => asTitle(stripHiddenText(title).text.replaceAll(/\s+/gu, " "));

/** The title a chat on a paired computer starts with (`acp/ingest.ts#sessionTitle`): the agent and the folder. */
const hostTitleOf = async (context: Pick<QueryContext, "db">, threadId: Id<"threads">): Promise<string | undefined> => {
    const session = await context.db
        .query("acpSessions")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .first();

    return session ? `${session.agentLabel} · ${session.folderLabel}`.slice(0, MAX_LENGTH.short) : undefined;
};

/** Whether nobody wrote this title: it is the default one, the start of the prompt, or a host chat's agent and folder. */
const isUnwritten = async (context: Pick<QueryContext, "db">, thread: Doc<"threads">, prompt: string): Promise<boolean> => {
    const { title } = thread;

    if (
        title === undefined ||
        title === "" ||
        title === DEFAULT_THREAD_TITLE ||
        title === cleanTitle(deriveLocalThreadTitle(prompt)) ||
        title === deriveLocalThreadTitle(prompt)
    ) {
        return true;
    }

    return thread.runner === "host" && title === (await hostTitleOf(context, thread._id));
};

const vNeed = v.object({
    /** The digest of the title as it is: a rename made meanwhile is kept. */
    expectedTitleDigest: v.string(),
    instructions: v.optional(v.string()),
    language: v.optional(v.string()),
    /** The local model to ask, `custom:<endpoint>/<model>`. */
    model: v.string(),
    prompt: v.string(),
    promptId: v.optional(v.string()),
});

/** What the owner's local model needs to title this chat, or `null` when it is not to: no such setting, a title somebody wrote, no prompt. */
export const getLocalTitleNeed = authQuery
    .input({
        /** The owner asked for a new title: one that was written is replaced too. */
        regenerate: v.optional(v.boolean()),
        threadId: v.id("threads"),
    })
    .output(v.union(v.null(), vNeed))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();
        const model = settings?.backgroundModel;

        if (!model) {
            return null;
        }

        const thread = await requireOwnedThread(ctx, args.threadId, userId);

        // `requireOwnedThread` refuses a locked chat, which keeps its title: the title is shown while it is locked.
        if (closedToTitles(thread, true)) {
            return null;
        }

        const prompt = await titlePromptIn(ctx, thread);

        if (!prompt || (args.regenerate !== true && !(await isUnwritten(ctx, thread, prompt.text)))) {
            return null;
        }

        return {
            expectedTitleDigest: await sha256Hex(thread.title ?? ""),
            ...(settings.threadTitleInstructions && { instructions: settings.threadTitleInstructions }),
            ...((thread.language ?? settings.language) && { language: thread.language ?? settings.language }),
            model,
            prompt: capTitlePrompt(prompt.text),
            ...(prompt.id !== undefined && { promptId: prompt.id }),
        };
    });

/**
 * Whether what `getLocalTitleNeed` hands out for `thread` holds text written from a sign-in not the user's own: title instructions still
 * set and so written, or the user's language (a chat's own language stands in for it) while their personalization is marked.
 */
const titleNeedByOthers = async (ctx: Pick<MutationContext, "db">, thread: Doc<"threads">, userId: string): Promise<boolean> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
    const instructionsByOthers = Boolean(settings?.threadTitleInstructions) && settings?.titleInstructionsByOthersAt !== undefined;
    const languageByOthers = thread.language === undefined && Boolean(settings?.language) && settings?.personalizationByImpersonator === true;

    return instructionsByOthers || languageByOthers;
};

/** Writes `title` when the chat still has the title of `expectedTitleDigest`, and says whether it did. */
const keepTitle = async (
    context: MutationContext,
    thread: Doc<"threads">,
    { expectedTitleDigest, promptId, title }: { expectedTitleDigest: string; promptId?: string; title: string },
): Promise<boolean> => {
    const clean = cleanTitle(title);

    return (
        clean !== "" &&
        // Everyone the chat is ever shared with reads its title: one that spells a term the owner masks is not kept.
        !(thread.userId && (await spellsOwnTerm(context, thread.userId, clean))) &&
        (await writeTitleIfUnchanged(context, { expectedTitleDigest, fromLocalModel: true, promptId, threadId: thread._id, title: clean }))
    );
};

/** Keeps a title the owner's local model wrote, while the chat still has the title it was asked for. */
export const saveLocalTitle = authMutation
    .use(rateLimit("chat/update"))
    .input({
        expectedTitleDigest: v.string().max(MAX_LENGTH.short),
        promptId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        title: v.sensitive(v.string().max(MAX_LENGTH.long)),
    })
    .output(v.object({ saved: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const thread = await requireOwnedThread(ctx, args.threadId, ctx.user.userId);

        // A title sent by a session that is not the owner's own (an admin acting as them, a browser extension's grant) is not the owner's words,
        // and the tools that list titles hand it on: the chat is marked in the same write (`agent/others-words.ts`). So is one the local model
        // may have written by title instructions or the user's language such a sign-in wrote, which `getLocalTitleNeed` hands out.
        if ((await titleNeedByOthers(ctx, thread, ctx.user.userId)) || (await callerSessionNotOwn(ctx))) {
            await markOthersWords(ctx, args.threadId, ctx.now);
        }

        const saved = !closedToTitles(thread, true) && (await keepTitle(ctx, thread, args));

        ctx.log.event("chat.save_local_title", { saved });

        return { saved };
    });

/**
 * Names a chat still called by the default title after the start of its prompt, as a chat with a local model is. It stands in while no
 * app that reaches the owner's local model has the chat open; that model's title replaces it then ({@link isUnwritten}).
 */
export const titleFromPrompt = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (closedToTitles(thread) || (thread.title && thread.title !== DEFAULT_THREAD_TITLE)) {
            return null;
        }

        const prompt = await titlePromptIn(ctx, thread);

        if (prompt) {
            await keepTitle(ctx, thread, {
                expectedTitleDigest: await sha256Hex(thread.title ?? ""),
                promptId: prompt.id,
                title: deriveLocalThreadTitle(prompt.text),
            });
        }

        return null;
    });
