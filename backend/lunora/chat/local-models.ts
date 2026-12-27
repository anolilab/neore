/**
 * Persistence for chats run against a `local-browser` endpoint.
 *
 * The browser streams the reply straight from the user's own Ollama / LM
 * Studio (`apps/web/src/features/local-models`) — the backend cannot reach
 * localhost and the SSRF guard keeps it that way — then hands the finished
 * turn here: the prompt, the reply text and what the reply measured (token
 * counts and times, for display only). No tools ran, no
 * title model is called (the prompt stays off hosted models), no memory
 * extraction is scheduled, and no credits move.
 *
 * Regenerate and edit follow the in-thread branching rules
 * (`agent/branch-tree.ts`) exactly as the gateway path does: a regenerate is a
 * reply with `promptMessageId` = the prompt and `failPendingSteps`, after
 * pointing the thread at it (so it lands as a SIBLING of the earlier reply); an edit saves the new prompt
 * through `saveEditedSiblingHandler`, then the reply under it.
 */
import { stripHiddenText } from "@neore/ai/utils";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx as MutationContext } from "../_generated/server";
import { callerSessionMarks } from "../auth/lib/caller-session";
import { modelListOf, policyOrganizationOf, readRunPolicy } from "../auth/lib/run-settings";
import { markOthersWords } from "../agent/others-words";
import { syncActiveAgent } from "../agent/agent-switch";
import { getThreadRow } from "../agent/branch-rows";
import { saveEditedSiblingHandler } from "../agent/branches";
import { fileForUser } from "../agent/files";
import { MAX_ATTACHED_FILES } from "../agent/file-attach-claim";
import { addMessagesHandler } from "../agent/messages";
import type { Message } from "../agent/validators";
import { splitAttachedParts } from "../lib/attached-parts";
import { maskRowsOnThisShard } from "./sensitive-terms-store";
import { insertThread, patchThread, takeThreadRunSeq } from "../agent/table-writes";
import { authMutation, rateLimit } from "../lib/crpc";
import { callerRestrictsFull, ownerNewChatMode } from "./lib/new-chat-mode";
import { ORGANIZATION_ENDPOINT_MESSAGE } from "./lib/custom-providers";
import type { ThreadPermissionMode } from "./lib/thread-permission-mode";
import { isWorkerThread } from "../sub-agents/functions";
import { storedRetentionHours } from "../lib/temporary-retention";
import { MAX_LENGTH } from "../lib/validators";
import { endActiveGoals, hasLiveStream } from "./goals/rows";
import { guestNoteIdOfMessage, guestTextPart } from "./lib/attached-text";
import {
    buildLocalPromptMessage,
    buildLocalReplyMessage,
    deriveLocalThreadTitle,
    loadCustomProviders,
    type LocalPromptImage,
    type LocalTurnOutcome,
    type LocalTurnUsage,
    MAX_LOCAL_ERROR_CHARS,
    MAX_LOCAL_PROMPT_CHARS,
    MAX_LOCAL_REPLY_CHARS,
    resolveLocalModel,
} from "./lib/local-turn";
import { requireOwnedThread } from "../agent/thread-read-access";
import {
    type DraftFrom,
    hasNotTypedMarks,
    mergeNotTypedMarks,
    type NotTypedMarks,
    notTypedMarksOfDraftFrom,
    notTypedMarksOfMessage,
    userTextContent,
    withNotTypedMarks,
} from "../lib/not-typed-text";
import { vDraftFrom } from "../lib/not-typed-text-validator";

/** A part of a stored prompt that goes into its edit as it is. */
type AttachedPart = Exclude<Extract<Message, { role: "user" }>["content"], string>[number];

/** Regenerate the reply to `messageId` (a prompt), or save an edit of it. Requires `threadId`. */
export interface LocalTurnBranch {
    kind: "edit" | "regenerate";
    messageId: Id<"messages">;
}

export interface SaveLocalTurnArgs {
    branch?: LocalTurnBranch;
    /** The prompt holds a composer draft the owner did not type (`lib/not-typed-text.ts`): it is saved marked. */
    draftFrom?: DraftFrom;
    error?: string;
    /** The prompt's images, uploaded by the composer: each must be a file the caller may attach. */
    fileIds?: Id<"chatFiles">[];
    language?: string;
    model: string;
    outcome: LocalTurnOutcome;
    prompt: string;
    reasoning?: string;
    reply: string;
    /** Hours until expiry when a NEW thread is `temporary`; ignored for an existing thread. */
    retentionHours?: number;
    /** A new thread created as a temporary chat, the same record the hosted composer path writes. */
    temporary?: boolean;
    threadId?: Id<"threads">;
    /** The owner's passcode proof, when the chat they save into is locked. */
    unlockProof?: string;
    /** Token counts and times of the reply, shown beside it and booked nowhere. */
    usage?: LocalTurnUsage;
}

export interface SaveLocalTurnResult {
    assistantMessageId: string;
    threadId: string;
    userMessageId: string;
}

type FileAccess = { threadId?: Id<"threads">; unlockProof: string | undefined; userId: string };

/** The image `fileId` names, `null` for a file the caller may not attach and for one that is no image. */
const promptImage = async (ctx: MutationContext, fileId: Id<"chatFiles">, access: FileAccess): Promise<LocalPromptImage | null> => {
    const file = await fileForUser(ctx, { fileId, ...access });

    return file?.mediaType.startsWith("image/") ? { fileId, mediaType: file.mediaType, storageId: file.storageId } : null;
};

/**
 * The images a new prompt names, checked as a hosted send checks them: the caller stored the bytes or they are in this chat, and
 * no locked chat holds them back. Checks and save share this mutation's transaction on the caller's own shard, so a lock cannot
 * commit in between and no attach claim is needed (`agent/file-attach-claim.ts`).
 */
const newPromptImages = async (ctx: MutationContext, fileIds: ReadonlyArray<Id<"chatFiles">>, access: FileAccess): Promise<LocalPromptImage[]> => {
    const images: LocalPromptImage[] = [];

    for (const fileId of fileIds) {
        const image = await promptImage(ctx, fileId, access);

        if (!image) {
            throw new LunoraError("NOT_FOUND", "Image not found");
        }

        images.push(image);
    }

    return images;
};

/** Exported for the harness test; the procedure below adds auth and the rate limit. */
export const saveLocalTurnHandler = async (
    ctx: MutationContext,
    userId: string,
    args: SaveLocalTurnArgs,
    /** What the caller's sign-in marks (`auth/lib/caller-session.ts#callerSessionMarks`): the prompt is saved with them, as `/chat/start` saves theirs. */
    {
        newThreadMode,
        organizationId,
        sessionMarks = {},
    }: {
        newThreadMode?: ThreadPermissionMode;
        /** The organization the caller's sign-in is in: the space of a new chat, whose model list a model of the person's own endpoint is outside. */
        organizationId?: string | null;
        sessionMarks?: NotTypedMarks;
    } = {},
): Promise<SaveLocalTurnResult> => {
    // The browser sends what the person typed or said; hidden characters never become a saved turn.
    const prompt = stripHiddenText(args.prompt).text;

    const fileIds = [...new Set(args.fileIds)];

    // A prompt of images alone has no text; so has a regenerate of one.
    if (!prompt.trim() && fileIds.length === 0 && args.branch?.kind !== "regenerate") {
        throw new LunoraError("BAD_REQUEST", "The prompt is empty");
    }

    const resolved = resolveLocalModel(args.model, await loadCustomProviders(ctx, userId));

    if ("error" in resolved) {
        throw new LunoraError("BAD_REQUEST", resolved.error);
    }

    if (args.branch && !args.threadId) {
        throw new LunoraError("BAD_REQUEST", "Regenerate and edit need a thread");
    }

    // The browser ran this turn on the person's own endpoint, which the gateway's filter never sees: an organization that lists the
    // models its members may use is outside it, so the turn is not saved there. A policy that cannot be read counts as a list.
    const spaceOf = policyOrganizationOf(args.threadId ? await ctx.db.get("threads", args.threadId) : null, organizationId);

    if (spaceOf !== null && modelListOf(await readRunPolicy(ctx, userId, spaceOf)).kind !== "none") {
        throw new LunoraError("FORBIDDEN", ORGANIZATION_ENDPOINT_MESSAGE);
    }

    // Before the thread is written: a refused file leaves no empty chat behind.
    const images = await newPromptImages(ctx, fileIds, { threadId: args.threadId, unlockProof: args.unlockProof, userId });
    const now = Date.now();
    let threadId: Id<"threads">;

    if (args.threadId) {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread || thread.deleted) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        if (thread.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot write to another user's thread");
        }

        // Owner, admitted for the rows below; a locked chat needs its proof.
        await requireOwnedThread(ctx, args.threadId, userId, args.unlockProof);

        // A worker's thread takes a turn only through `dispatchToWorker`, as the hosted entry points enforce.
        if (await isWorkerThread(ctx, args.threadId)) {
            throw new LunoraError("BAD_REQUEST", "This is a worker's thread. Message the worker from its thread instead of saving a chat turn here.");
        }

        threadId = args.threadId;
        // A turn the browser ran ends a goal like a sent message does: no review follows a local reply.
        const endedGoal = await endActiveGoals(ctx, threadId, "superseded");
        // A goal between rounds holds the thread `running` for its review, which this turn just cancelled; unless another run has it, give it back.
        const giveBack = endedGoal && !(await hasLiveStream(ctx, threadId));

        // A switched thread keeps its stored model: it is where the paths before the first switch recover their agent,
        // and a local model there would stop the send from taking its path's model (`MODEL_LOOKUP`). `lastReplyAt` also
        // ends any pause the thread was waiting on (`patchThread`).
        await patchThread(ctx.db, threadId, {
            lastReplyAt: now,
            ...(!thread.activeAgent && { model: args.model }),
            ...(giveBack && { status: "active" as const }),
            updatedAt: now,
        });
    } else {
        threadId = (await insertThread(
            ctx.db,
            {
                createdBy: userId,
                ...(args.language && { language: args.language }),
                lastReplyAt: now,
                mode: "text",
                model: args.model,
                ...(newThreadMode && { permissionMode: newThreadMode }),
                status: "active",
                tags: ["chat", "local"],
                title: deriveLocalThreadTitle(prompt),
                updatedAt: now,
                userId,
            },
            // A turn a session that is not the owner's own saved marks the chat below; it is never stamped as holding their words alone.
            { typedByOwner: !hasNotTypedMarks(sessionMarks) },
        )) as Id<"threads">;

        if (args.temporary) {
            const userSettings = await ctx.db
                .query("userSettings")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .unique();
            const hours = args.retentionHours ?? storedRetentionHours(userSettings?.temporaryChatRetentionHours);

            await ctx.runMutation(internal.agent.threads.createTemporaryThread, { expiresAt: now + hours * 60 * 60 * 1000, retentionHours: hours, threadId });
        }
    }

    // The turn is the owner's own text and their local model's reply, saved into a chat others may read: stored masked with their terms.
    // The reply is the browser's text: a session that is not the owner's own (an admin acting as them, an extension's grant) wrote this
    // turn, a regenerate with no new prompt too, so the chat no longer holds the owner's words alone.
    if (hasNotTypedMarks(sessionMarks)) {
        await markOthersWords(ctx, threadId, now);
    }

    const shared = await ctx.db.get("threads", threadId);
    const maskTurn = async <ROW extends { message?: unknown; reasoning?: string; text?: string }>(
        rows: ROW[],
    ): Promise<{ maskOwner?: string; rows: ROW[] }> => {
        const masked = shared ? await maskRowsOnThisShard(ctx, shared, userId, rows) : { rows };

        if (!masked) {
            throw new LunoraError("INTERNAL", "The turn was not saved: the chat owner's terms are not on this shard");
        }

        return masked;
    };
    const notTyped = mergeNotTypedMarks(sessionMarks, notTypedMarksOfDraftFrom(args.draftFrom));
    const userMessage = buildLocalPromptMessage(prompt, notTyped, images);
    const replyMessage = buildLocalReplyMessage({
        error: args.error,
        modelId: resolved.modelId,
        outcome: args.outcome,
        prompt,
        reasoning: args.reasoning,
        reply: args.reply,
        usage: args.usage,
    });

    if (args.branch) {
        const target = await getThreadRow(ctx, threadId, args.branch.messageId);

        if ((target?.message as { role?: string } | undefined)?.role !== "user") {
            throw new LunoraError("BAD_REQUEST", "Regenerate and edit take a prompt of this thread");
        }

        let promptId = args.branch.messageId;

        if (args.branch.kind === "edit") {
            // An edit of a guest's note the owner sent on is still the guest's words: it keeps the mark, as `/chat/edit` does.
            const guestNoteId = guestNoteIdOfMessage(target?.message as Parameters<typeof guestNoteIdOfMessage>[0]);
            // So does text the owner did not type (`lib/not-typed-text.ts`).
            const marks = mergeNotTypedMarks(notTyped, notTypedMarksOfMessage(target?.message as Parameters<typeof notTypedMarksOfMessage>[0]));
            const message =
                guestNoteId === undefined
                    ? { content: userTextContent(prompt, marks), role: "user" as const }
                    : { content: [withNotTypedMarks(guestTextPart(prompt, guestNoteId), marks)], role: "user" as const };

            // What was attached stays with the edited prompt, as with `/chat/edit`. A masked row's parts are masked already, so they are not masked again.
            const { attached } = splitAttachedParts<AttachedPart>((target?.message as { content?: unknown } | undefined)?.content);
            const isMasked = target?.maskOwner !== undefined;
            const typed = typeof message.content === "string" ? [{ text: message.content, type: "text" as const }] : message.content;
            const maskedEdit = await maskTurn([
                attached.length === 0 ? { message } : { message: { ...message, content: [...(isMasked ? [] : attached), ...typed] } },
            ]);
            const edited = maskedEdit.rows[0]!.message;

            promptId = await saveEditedSiblingHandler(ctx, {
                ...(target?.fileIds && { fileIds: target.fileIds as Id<"chatFiles">[] }),
                ...(maskedEdit.maskOwner !== undefined && { maskOwner: maskedEdit.maskOwner }),
                message: isMasked && Array.isArray(edited.content) ? { ...edited, content: [...attached, ...edited.content] } : edited,
                originalMessageId: promptId,
                userId,
            });
        } else {
            // As the gateway's regenerate: the new reply is then the prompt's latest
            // child, and `addMessagesHandler` advances the leaf onto it.
            await patchThread(ctx.db, threadId, { activeLeafMessageId: promptId });
            await syncActiveAgent(ctx, threadId, promptId);
            // A local reply has no stream row: a regenerate still moves the thread's run counter, so a stop by id of a run before it
            // reads replaced (an edit's save above moves it itself).
            await takeThreadRunSeq(ctx.db, threadId as Id<"threads">);
        }

        // `failPendingSteps` marks a fresh reply to an existing prompt — what makes
        // it a sibling of the earlier reply rather than its child (`resolveBranchParent`).
        const maskedReply = await maskTurn([replyMessage]);
        const { messages } = await addMessagesHandler(ctx, {
            failPendingSteps: true,
            ...(maskedReply.maskOwner !== undefined && { maskOwner: maskedReply.maskOwner }),
            messages: maskedReply.rows,
            promptMessageId: promptId,
            threadId,
            userId,
        });
        const [replyRow] = messages;

        if (!replyRow) {
            throw new LunoraError("INTERNAL", "Failed to save the local reply");
        }

        return { assistantMessageId: replyRow._id, threadId, userMessageId: promptId };
    }

    // A fresh local turn is a newer reply too, for a stop by id of an earlier run.
    await takeThreadRunSeq(ctx.db, threadId as Id<"threads">);

    const maskedTurn = await maskTurn([userMessage, replyMessage]);
    const { messages } = await addMessagesHandler(ctx, {
        fromUser: true,
        ...(maskedTurn.maskOwner !== undefined && { maskOwner: maskedTurn.maskOwner }),
        messages: maskedTurn.rows,
        threadId,
        userId,
    });
    const [userRow, assistantRow] = messages;

    if (!userRow || !assistantRow) {
        throw new LunoraError("INTERNAL", "Failed to save the local turn");
    }

    return { assistantMessageId: assistantRow._id, threadId, userMessageId: userRow._id };
};

/** A count or a time a browser reports: a whole number, and small enough that no sum of a chat's replies leaves the safe range. */
const isReportedNumber = (value: number): boolean => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;

export const saveLocalTurn = authMutation
    // Same family as a hosted message: this writes two rows per call.
    .use(rateLimit("chat/message"))
    .input({
        /** Regenerate the reply to a prompt, or save an edit of it, as a sibling branch. */
        branch: v.optional(v.object({ kind: v.union(v.literal("regenerate"), v.literal("edit")), messageId: v.id("messages") })),
        draftFrom: v.optional(vDraftFrom),
        error: v.optional(v.string().check((value) => value.length <= MAX_LOCAL_ERROR_CHARS * 4, { message: "Error too long" })),
        /** The prompt's images. Not for a branch: a regenerate and an edit keep the prompt's own. */
        fileIds: v.optional(v.array(v.id("chatFiles")).max(MAX_ATTACHED_FILES)),
        language: v.optional(v.string().check((value) => value.length <= 20, { message: "Invalid language" })),
        /** `custom:<providerId>/<modelId>` naming the caller's own `local-browser` endpoint. */
        model: v.string().check((value) => value.length <= 300, { message: "Invalid model id" }),
        outcome: v.union(v.literal("complete"), v.literal("aborted"), v.literal("failed")),
        prompt: v.string().check((value) => value.length <= MAX_LOCAL_PROMPT_CHARS, { message: "Prompt too long" }),
        reasoning: v.optional(v.string().check((value) => value.length <= MAX_LOCAL_REPLY_CHARS, { message: "Reasoning too long" })),
        reply: v.string().check((value) => value.length <= MAX_LOCAL_REPLY_CHARS, { message: "Reply too long" }),
        /** Hours until expiry when a new thread is `temporary`; the same 1-168 range as the hosted path. */
        retentionHours: v.optional(v.number().check((value) => value >= 1 && value <= 168, { message: "Invalid retention" })),
        /** Start a NEW thread as a temporary chat (ignored when `threadId` is set). */
        temporary: v.optional(v.boolean()),
        /** Omit to start a new thread. */
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        usage: v.optional(
            v.object({
                cachedInputTokens: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
                completionTokens: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
                durationMs: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
                promptTokens: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
                reasoningTokens: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
                ttftMs: v.optional(v.number().check(isReportedNumber, { message: "Invalid usage" })),
            }),
        ),
    })
    .output(v.object({ assistantMessageId: v.string(), threadId: v.string(), userMessageId: v.string() }))
    .mutation(async ({ args, ctx }) => {
        // A new thread starts in the owner's default mode (`ownerNewChatMode`); a turn on an existing thread keeps its own.
        const newThreadMode = args.threadId === undefined ? await ownerNewChatMode(ctx, ctx.user.userId, () => callerRestrictsFull(ctx)) : undefined;
        const result = await saveLocalTurnHandler(ctx, ctx.user.userId, args, {
            newThreadMode,
            organizationId: ctx.user.activeOrganization?.id ?? null,
            sessionMarks: await callerSessionMarks(ctx),
        });

        ctx.log.event("chat.save_local_turn", { branched: args.branch !== undefined, newThread: args.threadId === undefined, outcome: args.outcome });

        return result;
    });
