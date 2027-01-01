import type { InferArgs, PaginationResult } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx as MutationContext, type QueryCtx as QueryContext } from "../_generated/server";
import { query } from "../lib/crpc";
import { assertRunHeld, vRunHold } from "../chat/lib/run-epoch";
import { withholdOwnerOnlyParts, withholdPrivateToolResults } from "../chat/lib/private-tool-results";
import { takeWaitedResults } from "../sub-agents/waits";
import { getAuthUserIdentity } from "../auth";
import { getSession } from "../auth/session";
import { labelOthersRows, maskRowsOnThisShard, viewRowsFor } from "../chat/sensitive-terms-store";
import { omit } from "../lib/collections";
import { linkTypedIssues } from "../source-control/issue-links";

/**
 * Message operations.
 * Migrated from `@neore/backend-agent` component.
 *
 * NOTE: fileIds reference 'chatFiles' table (renamed from 'files')
 */
import { assert, throwThreadNotFound } from "../lib/error-helpers";
import { MAX_LENGTH, paginationOptionsValidator } from "../lib/validators";
import { throwThreadLocked, isThreadLocked } from "../lib/thread-lock";
import { systemDb } from "../lib/rls/scope";
import { mergedStream, stream } from "../lib/streams";
// Not through the `./client` barrel: it re-exports this module, so importing
// it here is a cycle, and whichever side loads first sees the other's
// validators as `undefined` at `.output(v.from(...))`.
import {
    DEFAULT_MESSAGE_RANGE,
    DEFAULT_RECENT_MESSAGES,
    extractText,
    FORK_COPY_MAX_FILE_REFS,
    FORK_PATH_SLICE_MAX,
    isTool,
    sorted,
    typedTextColumn,
} from "./shared";
import {
    type Message,
    type MessageDoc,
    type MessageStatus,
    vMessageDoc as vMessageDocument,
    vMessagePatchFields,
    vMessageEmbeddingsWithDimension,
    vMessageStatus,
    vMessageWithMetadataInternal,
    type TypedPromptRow,
    vTypedPromptRow,
    vPaginationResult,
} from "./validators";
import { agentSwitchOf, withoutSwitchIds } from "./agent-switch-logic";
import { candidatesOnActivePath, parentOf, resolveLeafRow } from "./branch-rows";
import { BRANCH_ROOT, resolveBranchParent } from "./branch-tree";
import { changeMessageFiles, changeRefcount } from "./files";
import { filteredMessagesPage } from "./filtered-page";
import { isStoppedMedia } from "../chat/lib/media-run-stamp";
import { rowsForViewer } from "./connector-state-shape";
import { orgReaderMessageRow } from "./org-reader-projection";
import { resolveThreadReadAccess } from "./thread-read-access";
import { isLockedWithoutProof, isUnlockProofValid } from "./thread-passcode";
import { getStreamingMessagesWithMetadata } from "./streams";
import { insertVector, searchVectors } from "./vector/index";
import { deleteVectorRow, setInputNeeded, takeThreadRunSeq } from "./table-writes";
import { findVectorRow, validateVectorDimension, type VectorTableId, type VectorTableName, vVectorId } from "./vector/tables";
import { patchRow, withoutUndefined } from "../lib/patch";
import { admittedThreadDb } from "./admitted-thread-db";
import { ownedChatFileIdsIn } from "../lib/storage-ownership";
import { capSearchTerms } from "../chat/lib/search-terms";

/**
 * A row as message reads and streams return it: without the server-only columns (`SERVER_ONLY_MESSAGE_COLUMNS`), so the
 * prompt search's `typedText` never reaches a client beside `text`.
 */
export const publicMessage = (message: Doc<"messages">): MessageDoc => {
    // eslint-disable-next-line sonarjs/no-unused-vars -- the rest pattern is the point of this line
    const { copiedFromMessageId: _copiedFrom, ownHere: _ownHere, typedHere: _typedHere, typedText: _typedText, ...visible } = message;

    // Optional fields are never null at runtime (only undefined),
    // but the column builders generate null|T types in TypeScript.
    // Safe cast: runtime values are always T | undefined, never null.
    return visible as unknown as MessageDoc;
};

/** A row as the prompt search reads it (`vTypedPromptRow`): only what `sentPromptOf` decides with. */
const typedPromptRowOf = (message: Doc<"messages">): TypedPromptRow =>
    withoutUndefined({
        _creationTime: message._creationTime,
        _id: message._id,
        agentName: message.agentName ?? undefined,
        createdAt: message.createdAt ?? undefined,
        masked: message.maskOwner === undefined ? undefined : true,
        message: (message.message ?? undefined) as TypedPromptRow["message"],
        order: message.order,
        stepOrder: message.stepOrder,
        threadId: message.threadId,
        tool: message.tool,
        typedText: message.typedText ?? undefined,
        userId: message.userId ?? undefined,
    }) as TypedPromptRow;

export const deleteMessage = async (context: MutationContext, messageDocument: Doc<"messages">) => {
    await context.db.delete("messages", messageDocument._id);

    if (messageDocument.embeddingId) {
        await deleteVectorRow(context.db, messageDocument.embeddingId as Id<VectorTableName>);
    }

    if (messageDocument.fileIds) {
        await changeRefcount(context, messageDocument.fileIds, []);
    }
};

export const deleteByIds = internalMutation
    .input({ messageIds: v.array(v.id("messages")) })
    .output(v.array(v.id("messages")))
    .mutation(async ({ args, ctx }) => {
        const deletedMessageIds: Id<"messages">[] = [];

        // One at a time: `deleteMessage` releases file references read-modify-write, so
        // parallel deletes of messages sharing a file lose decrements (`changeRefcount`).
        for (const id of args.messageIds) {
            const message = await ctx.db.get("messages", id);

            if (message) {
                await deleteMessage(ctx, message);
                deletedMessageIds.push(id);
            }
        }

        return deletedMessageIds;
    });

/**
 * Was `vMessageDocFields.status.members.map((m) => m.value)` — the previous validators
 * carried their union members at runtime; Lunora's do not. Written out, and
 * `satisfies` keeps it honest against the validator's inferred type.
 */
export const messageStatuses = ["pending", "success", "failed"] as const satisfies ReadonlyArray<MessageStatus>;

export const deleteByOrder = internalMutation
    .input({
        endOrder: v.number(),
        endStepOrder: v.optional(v.number()),
        startOrder: v.number(),
        startStepOrder: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(
        v.object({
            isDone: v.boolean(),
            lastOrder: v.optional(v.number()),
            lastStepOrder: v.optional(v.number()),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const messages = await orderedMessagesStream(ctx, {
            sortOrder: "asc",
            startOrder: args.startOrder,
            startOrderBound: "gte",
            threadId: args.threadId,
        })
            .narrow<Doc<"messages">>({
                lowerBound: args.startStepOrder ? [args.startOrder, args.startStepOrder] : [args.startOrder],
                lowerBoundInclusive: true,
                upperBound: args.endStepOrder ? [args.endOrder, args.endStepOrder] : [args.endOrder],
                upperBoundInclusive: false,
            })
            .take(64);

        // One at a time: parallel deletes lose `chatFiles` refcount decrements.
        for (const m of messages) {
            await deleteMessage(ctx, m as unknown as Doc<"messages">);
        }

        return {
            isDone: messages.length < 64,
            lastOrder: messages.at(-1)?.order,
            lastStepOrder: messages.at(-1)?.stepOrder,
        };
    });

const addMessagesArgs = {
    agentName: v.optional(v.string()),
    /** The text of the message these rows edit (`source-control/issue-links.ts`): only issue links it did not hold are linked. */
    editedFrom: v.optional(v.string()),
    embeddings: v.optional(vMessageEmbeddingsWithDimension),
    failPendingSteps: v.optional(v.boolean()),
    /** A person sent these user messages into the thread: only then do they count as a reply (`threads.lastUserMessageAt`). */
    fromUser: v.optional(v.boolean()),
    hideFromUserIdSearch: v.optional(v.boolean()),
    /**
     * Whether the issue links typed in these user rows are linked to the thread (`source-control/issue-links.ts`). Absent: as
     * `fromUser`. A chat's first send sets it (it is no reply), an import clears it (nobody is sending it).
     */
    linkIssues: v.optional(v.boolean()),
    /** The person whose sensitive terms masked every row of this batch (`maskStoredRow`): set only by an action that masked it. */
    maskOwner: v.optional(v.string()),
    messages: v.array(vMessageWithMetadataInternal),
    overrideOrder: v.optional(v.number()),
    /** Nothing but the owner's own words and commands they picked is in these (`messages.ownHere`). */
    ownHere: v.optional(v.literal(true)),
    /** Explicit branch parent for the first row inserted — see `branch-tree.ts`. */
    parentMessageId: v.optional(v.string()),
    pendingMessageId: v.optional(v.id("messages")),
    promptMessageId: v.optional(v.id("messages")),
    /** The streamed run that saves: refused here, in the same transaction as the rows, once a newer run holds its stream. */
    runHold: v.optional(vRunHold),
    /** A new chat reply with no stream row (a media reply): it takes the thread's next run number in the same transaction as its rows. */
    takesRunSeq: v.optional(v.literal(true)),
    threadId: v.id("threads"),
    /** The owner provably typed these user rows of a chat on a computer (`messages.typedHere`). */
    typedHere: v.optional(v.literal(true)),
    userId: v.optional(v.string()),
};

export const addMessages = internalMutation
    .input(addMessagesArgs)
    .output(v.from(v.object({ messages: v.array(vMessageDocument) })))
    .mutation(async ({ args, ctx }) => await addMessagesHandler(ctx, args));

export async function addMessagesHandler(context: MutationContext, args: InferArgs<typeof addMessagesArgs>) {
    let { userId } = args;
    const { threadId } = args;

    if (!userId && args.threadId) {
        const thread = await context.db.get("threads", args.threadId);

        assert(thread, `Thread ${args.threadId} not found`);
        userId = thread.userId ?? undefined;
    }

    const {
        editedFrom,
        embeddings,
        failPendingSteps,
        fromUser,
        hideFromUserIdSearch,
        linkIssues = args.fromUser,
        messages,
        overrideOrder,
        parentMessageId,
        pendingMessageId,
        promptMessageId,
        runHold,
        takesRunSeq,
        ...rest
    } = args;

    await assertRunHeld(context, runHold);

    const promptMessage = promptMessageId && (await context.db.get("messages", promptMessageId));

    // Unset for a thread that never branched. Otherwise a row inserted right
    // under the stored leaf becomes the leaf, which keeps `resolveLeafRow`'s
    // descent at zero steps.
    const threadDocument = await context.db.get("threads", threadId);

    // A run can end after its chat was deleted: a message saved now would be found by nothing, the account's erasure included.
    if (threadDocument === null) {
        return throwThreadNotFound();
    }

    let activeLeafId = threadDocument?.activeLeafMessageId ?? undefined;
    // A continuation (tool approval) owns a fresh `order` and saves into it
    // once per step; later saves resume after the rows earlier ones put there.
    const lastInOverrideOrder = overrideOrder === undefined ? null : await getMaxMessage(context, threadId, overrideOrder);
    // In-thread branching (`branch-tree.ts`): the first row this call inserts
    // may start a branch, and then it has to name its parent explicitly.
    const branchParentId = await resolveBranchParent(
        {
            activeLeafId,
            continuationHasRows: lastInOverrideOrder !== null,
            dividerUnderPromptId:
                failPendingSteps && promptMessage && activeLeafId ? await dividerUnder(context, activeLeafId as Id<"messages">, promptMessage._id) : undefined,
            explicitParentId: parentMessageId,
            failPendingSteps,
            firstRole: messages[0]?.message.role,
            overrideOrder,
            patchesPending: pendingMessageId !== undefined,
            prompt: promptMessage ? { _id: promptMessage._id, role: (promptMessage.message as { role?: string } | undefined)?.role } : undefined,
            promptMessageId,
        },
        async () => {
            if (!activeLeafId) {
                return undefined;
            }

            const leafRow = await resolveLeafRow(context, threadId, activeLeafId);

            return leafRow?._id;
        },
    );

    if (failPendingSteps) {
        assert(args.threadId, "threadId is required to fail pending steps");
        const pendingMessages = await context.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadId).eq("status", "pending"))
            .order("desc")
            .take(100);

        await Promise.all(
            pendingMessages
                .filter((m) => !promptMessage || m.order === promptMessage.order)
                .filter((m) => !pendingMessageId || m._id !== pendingMessageId)
                .map(async (m) => {
                    if (m.embeddingId) {
                        await deleteVectorRow(context.db, m.embeddingId as Id<VectorTableName>);
                    }

                    // The vector was just deleted, so the field is REMOVED
                    // (`patchRow`): a dangling id would point search at nothing.
                    await patchRow(context.db, "messages", m, { embeddingId: undefined, error: "Restarting", status: "failed" });
                }),
        );
    }

    let order;
    let stepOrder;
    let isFail = false;
    let error: string | undefined;

    if (overrideOrder !== undefined) {
        // Resume after earlier saves rather than restarting at 0 and colliding.
        order = overrideOrder;
        stepOrder = lastInOverrideOrder?.stepOrder ?? -1;
    } else if (promptMessageId) {
        assert(promptMessage, `Parent message ${promptMessageId} not found`);
        // Cross-thread guard: a caller could otherwise pass a promptMessageId
        // from another thread and corrupt ordering in args.threadId.
        assert(promptMessage.threadId === threadId, `Parent message ${promptMessageId} does not belong to thread ${threadId}`);

        if (promptMessage.status === "failed") {
            isFail = true;
            error = promptMessage.error ?? error ?? "The prompt message failed";
        }

        order = promptMessage.order;
        const maxMessage = await getMaxMessage(context, threadId, order);

        stepOrder = maxMessage?.stepOrder ?? promptMessage.stepOrder;
    } else {
        const maxMessage = await getMaxMessage(context, threadId);

        order = maxMessage?.order ?? -1;
        stepOrder = maxMessage?.stepOrder ?? -1;
    }

    const toReturn: Doc<"messages">[] = [];
    let insertedAny = false;

    if (embeddings) {
        assert(embeddings.vectors.length === messages.length, "embeddings.vectors.length must match messages.length");
    }

    // A private-chat-only tool's result is checked against the chat as it is now, in the write that stores it.
    const toSave = await withholdPrivateToolResults(context, threadId, userId, messages);

    for (const [i, entry] of toSave.entries()) {
        if (!entry) {
            continue;
        }

        const message = await withToolResultFiles(context, userId, entry);
        let embeddingId: VectorTableId | undefined;
        const vector = embeddings?.vectors[i];

        if (vector && !isFail && message.status !== "failed") {
            embeddingId = await insertVector(context, embeddings.dimension, {
                model: embeddings.model,
                table: "messages",
                threadId,
                userId: hideFromUserIdSearch ? undefined : userId,
                vector,
            });
        }

        const text = hideFromUserIdSearch ? undefined : extractText(message.message);
        const messageDocument = {
            ...rest,
            ...message,
            embeddingId,
            error: isFail ? error : message.error,
            status: isFail ? "failed" : (message.status ?? "success"),
            text,
            tool: isTool(message.message),
            typedText: typedTextColumn(message.message, text),
            userId,
            ...(args.maskOwner !== undefined && { maskOwner: args.maskOwner }),
            // Not `satisfies Omit<WithoutSystemFields<Doc<"messages">>, …>`.
            //
            // `message.usage` comes from a VALIDATED INPUT, so its optional fields
            // render as `key: T | undefined`; the same fields on the Doc render as
            // `key?: T`. Identical data, two spellings, and
            // `satisfies` compares them structurally. The insert below is the real
            // check — it takes the Doc shape and will reject a genuinely wrong
            // field.
        };

        if (i === 0 && pendingMessageId) {
            const pendingMessage = await context.db.get("messages", pendingMessageId);

            assert(pendingMessage, `Pending msg ${pendingMessageId} not found`);

            // A media run its person stopped keeps its Stopped reply: a result that arrives after Stop (`chat/media-stop.ts`) is dropped,
            // never written over it. Its files were never attached, so none are given back or taken here.
            if (isStoppedMedia(pendingMessage.providerMetadata)) {
                toReturn.push(pendingMessage);
                continue;
            }

            if (pendingMessage.status === "failed") {
                isFail = true;
                error = `Trying to update a message that failed: ${pendingMessageId}, error: ${pendingMessage.error ?? error}`;
                messageDocument.status = "failed";
                messageDocument.error = error;
            }

            if (message.fileIds) {
                await changeMessageFiles(context, threadId, pendingMessage.fileIds ?? [], message.fileIds);
            }

            // Other undefined fields mean "unchanged" — the shard engine rejects
            // a patch that sets one to undefined, and the throw would be
            // swallowed by the agent's `onStepFinish`, leaving the row pending
            // forever. `embeddingId` is the exception: it describes the NEW
            // content, so an old vector must not survive it (`patchRow` removes
            // the field when there is no new one).
            await patchRow(context.db, "messages", pendingMessage, {
                ...withoutUndefined({ ...messageDocument, order: pendingMessage.order, stepOrder: pendingMessage.stepOrder }),
                ...(pendingMessage.embeddingId !== undefined && { embeddingId: messageDocument.embeddingId }),
                // So are typed words: a pending row's must not stay searchable once its saved content has none.
                ...(pendingMessage.typedText !== undefined && { typedText: messageDocument.typedText }),
            });
            // The row AS PATCHED: callers read the saved content back (the
            // approval requests a paused run records, the text memory
            // extraction reads), and the pre-patch row has an empty body.
            toReturn.push((await context.db.get("messages", pendingMessage._id)) ?? pendingMessage);
            continue;
        }

        if (message.message.role === "user") {
            if (promptMessage && promptMessage.order === order) {
                const maxMessage = await getMaxMessage(context, threadId);

                order = (maxMessage?.order ?? order) + 1;
            } else {
                order += 1;
            }

            stepOrder = 0;
        } else {
            if (order < 0) {
                order = 0;
            }

            stepOrder += 1;
        }

        await pinFollowingRowParent(context, threadId, order);

        const insertedId = await context.db.insert("messages", {
            createdAt: Date.now(),
            ...messageDocument,
            // Only the first row inserted; the rest follow it implicitly.
            ...(!insertedAny && branchParentId !== undefined && { parentMessageId: branchParentId }),
            order,
            stepOrder,
        });

        insertedAny = true;
        const messageId = insertedId as Id<"messages">;

        if (linkIssues === true && threadDocument && message.message.role === "user") {
            await linkTypedIssues(context, { editedFrom, message: message.message, thread: threadDocument, typedText: messageDocument.typedText, userId });
        }

        if (activeLeafId) {
            const inserted = await context.db.get("messages", messageId);
            const parent = inserted && (await parentOf(context, threadId, inserted));

            if (parent?._id === activeLeafId) {
                await context.db.patch("threads", threadId, { activeLeafMessageId: messageId });
                activeLeafId = messageId;
            }
        }

        if (message.fileIds) {
            await changeMessageFiles(context, threadId, [], message.fileIds);
        }

        toReturn.push((await context.db.get("messages", messageId))!);
    }

    // A sub-agent result the lead waited for is in these rows now, so it is not posted as a message too.
    if (!isFail) {
        await takeWaitedResults(
            context,
            threadId,
            toSave.flatMap((entry) => entry ?? []),
        );
    }

    // A saved reply is activity on its own: readers that look at threads by `updatedAt` (the routines' quiet check)
    // must see it even when the stream that would normally bump the thread never starts.
    if (threadDocument && messages.some((item) => item.message.role === "user")) {
        const now = Date.now();

        await context.db.patch("threads", threadId, { updatedAt: now, ...(fromUser === true && { lastUserMessageAt: now }) });

        // The owner is back in the chat: a command there no longer has to call them. One that still waits is marked again by its agent.
        if (fromUser === true && threadDocument.inputNeededUntil !== undefined && args.userId === threadDocument.userId) {
            await setInputNeeded(context.db, threadId, undefined);
        }
    }

    // Only for a reply that was saved: an empty batch starts nothing.
    if (takesRunSeq === true && insertedAny) {
        await takeThreadRunSeq(context.db, threadId);
    }

    return { messages: toReturn.map((item) => publicMessage(item)) };
}

/**
 * A tool result's stored media — sandbox outputs, image edits, upscales — is
 * referenced only INSIDE its output, never in the message's `fileIds`, and
 * the unused-file sweep deletes every refcount-0 file after a day: the chart a
 * user downloaded yesterday was gone today. So the chat files a tool message
 * references, and its author holds a grant for, join its `fileIds`: counted
 * while the message exists, released by `deleteMessage` when the message, its
 * thread or the account is deleted.
 */
const withToolResultFiles = async <M extends { fileIds?: Id<"chatFiles">[]; message: { content?: unknown; role?: string } }>(
    context: MutationContext,
    userId: string | undefined,
    message: M,
): Promise<M> => {
    if (message.message.role !== "tool" || !userId) {
        return message;
    }

    const referenced = await ownedChatFileIdsIn(context.db, userId, message.message.content);

    if (referenced.length === 0) {
        return message;
    }

    return { ...message, fileIds: [...new Set([...(message.fileIds ?? []), ...referenced])] };
};

/** `leafId` when it is an agent-switch divider hanging directly under `promptId` — what a regenerate of the newest turn points at. */
const dividerUnder = async (context: MutationContext, leafId: Id<"messages">, promptId: Id<"messages">): Promise<Id<"messages"> | undefined> => {
    const leaf = await context.db.get("messages", leafId);

    return leaf && leaf.parentMessageId === promptId && agentSwitchOf(leaf) ? leaf._id : undefined;
};

/**
 * A row with no `parentMessageId` follows the row before it (`branch-tree.ts`).
 * Inserting at the end of an `order` that is NOT the thread's last — a
 * regenerated reply or a tool result in an earlier turn — would silently make
 * the new row the parent of the first row of the next order. Pin that row to
 * its current parent first, so the insert changes nothing that was there.
 * One indexed read, and nothing more, for an ordinary append at the end.
 */
export const pinFollowingRowParent = async (context: MutationContext, threadId: Id<"threads">, order: number): Promise<void> => {
    const nextRow = await context.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId).gt("order", order))
        .order("asc")
        .first();

    if (!nextRow || nextRow.parentMessageId) {
        return;
    }

    const previousRow = await context.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId).lte("order", order))
        .order("desc")
        .first();

    await context.db.patch("messages", nextRow._id, { parentMessageId: previousRow?._id ?? BRANCH_ROOT });
};

export const getMaxMessage = async (context: QueryContext, threadId: Id<"threads">, order?: number): Promise<Doc<"messages"> | null> =>
    (await orderedMessagesStream(context, {
        sortOrder: "desc",
        startOrder: order,
        startOrderBound: "eq",
        threadId,
    }).first()) as Doc<"messages"> | null;

const orderedMessagesStream = (
    context: QueryContext,
    args: {
        sortOrder: "asc" | "desc";
        startOrder?: number;
        startOrderBound?: "gte" | "eq";
        threadId: Id<"threads">;
    },
) =>
    stream(context.db)
        .query<Doc<"messages">>("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => {
            const qq = q.eq("threadId", args.threadId);

            if (args.startOrder !== undefined) {
                if (args.startOrderBound === "gte") {
                    return qq.gte("order", args.startOrder);
                }

                return qq.eq("order", args.startOrder);
            }

            return qq;
        })
        .order(args.sortOrder);

export const finalizeMessage = internalMutation
    .input({
        messageId: v.id("messages"),
        result: v.union(v.object({ status: v.literal("success") }), v.object({ error: v.string(), status: v.literal("failed") })),
    })
    .output(v.null())
    .mutation(async ({ args: { messageId, result }, ctx }) => {
        const message = await ctx.db.get("messages", messageId);

        // A stop deletes an empty pending row before it aborts the model (chat/streaming/persistent/library.ts), so the abort's fail finds none.
        if (!message) {
            console.debug("Trying to finalize a message that no longer exists");

            return null;
        }

        if (message.status !== "pending") {
            console.debug("Trying to finalize a message that's already", message.status);

            return null;
        }

        // `messages.message` is `v.optional(v.any())` in `schema.ts`, so it types as
        // `unknown`. Codegen WOULD type it from `vMessage` (it follows imported
        // validators since anolilab/lunora#651), but a typed column also validates
        // every write, and stored messages do not all match `vMessage` (e.g. a
        // tool-call part without `toolCallId`) — tried 2026-10-07: four tests and
        // one type check failed. `Message` is the shape this column has always held;
        // the read is narrowed here rather than left to `?.` on an `unknown`.
        if (!(message.message as Message | undefined)?.content.length) {
            const messages = await getStreamingMessagesWithMetadata(ctx, message, result);

            if (messages.length > 0) {
                // The deltas hold the author's text with their terms restored: in a shared thread it is stored masked, or not at all.
                const thread = await ctx.db.get("threads", message.threadId);
                const author = message.userId ?? thread?.userId;
                const masked = thread && author ? await maskRowsOnThisShard(ctx, thread, author, messages) : { rows: messages };

                if (masked) {
                    await addMessagesHandler(ctx, {
                        agentName: message.agentName ?? undefined,
                        embeddings: undefined,
                        failPendingSteps: false,
                        ...(masked.maskOwner !== undefined && { maskOwner: masked.maskOwner }),
                        messages: masked.rows,
                        pendingMessageId: messageId,
                        threadId: message.threadId,
                        userId: message.userId ?? undefined,
                    });

                    return null;
                }

                // The text cannot be kept unmasked: the reply ends as failed, as one with no text does.
                result = { error: "The reply was not finished when its run ended.", status: "failed" };
            }
        }

        if (result.status === "failed") {
            if (message.embeddingId) {
                await deleteVectorRow(ctx.db, message.embeddingId as Id<VectorTableName>);
            }

            // Vector deleted above, so the field is removed rather than left dangling.
            await patchRow(ctx.db, "messages", message, { embeddingId: undefined, error: result.error, status: "failed" });
        } else {
            await ctx.db.patch("messages", messageId, { status: "success" });
        }

        return null;
    });

export const updateMessage = internalMutation
    .input({
        messageId: v.id("messages"),
        // Set by an action that masked the new `message` in a shared thread (`updateMessageFor`).
        patch: v.object({ ...vMessagePatchFields, maskOwner: v.optional(v.string()) }),
    })
    .output(v.from(vMessageDocument))
    .mutation(async ({ args, ctx }) => {
        const message = await ctx.db.get("messages", args.messageId);

        assert(message, `Message ${args.messageId} not found`);

        if (args.patch.fileIds) {
            await changeMessageFiles(ctx, message.threadId, message.fileIds ?? [], args.patch.fileIds as unknown as Id<"chatFiles">[]); // fileIds may be typed as string[] from validator
        }

        // Absent keys stay as they are; `embeddingId: undefined` below REMOVES
        // the field (`patchRow`).
        const patch: Partial<Doc<"messages">> = withoutUndefined(args.patch) as Partial<Doc<"messages">>;

        if (args.patch.message !== undefined) {
            patch.message = args.patch.message;
            patch.tool = isTool(args.patch.message);
            patch.text = extractText(args.patch.message);
            const typedText = typedTextColumn(args.patch.message, patch.text);

            // Removed when nothing is typed any more (`patchRow` drops an unset field), so an edit leaves no old words searchable.
            if (typedText !== undefined || message.typedText !== undefined) {
                patch.typedText = typedText;
            }
        }

        if (args.patch.status === "failed") {
            if (message.embeddingId) {
                await deleteVectorRow(ctx.db, message.embeddingId as Id<VectorTableName>);
            }

            patch.embeddingId = undefined;
        }

        await patchRow(ctx.db, "messages", message, patch);

        // A rewrite of what a message says moves the thread's revision in the same transaction, so a fork that copies the history in several
        // batches (`openHostFork`) can tell that an EARLIER copied message changed, which the epoch of a reply edit and the digest of the last
        // message cannot.
        if (args.patch.message !== undefined || args.patch.status !== undefined || args.patch.error !== undefined || args.patch.fileIds !== undefined) {
            const thread = await ctx.db.get("threads", message.threadId);

            if (thread) {
                await ctx.db.patch("threads", thread._id, { messageContentRevision: (thread.messageContentRevision ?? 0) + 1 });
            }
        }

        return publicMessage((await ctx.db.get("messages", args.messageId))!);
    });

export const patchMessageTiming = internalMutation
    .input({
        durationMs: v.number(),
        messageId: v.id("messages"),
        ttftMs: v.optional(v.number()),
    })
    .mutation(async ({ args, ctx }) => {
        const message = await ctx.db.get("messages", args.messageId);

        if (!message) {
            return;
        }

        // No cast: `usage`'s token counts are optional in the schema precisely
        // because this writer can run before any are known, producing a usage row
        // that holds only timings. See the note on `messages.usage` in the
        // generator's NARROWED_COLUMNS.
        await ctx.db.patch("messages", args.messageId, {
            usage: {
                ...message.usage,
                durationMs: args.durationMs,
                ...(args.ttftMs !== undefined && { ttftMs: args.ttftMs }),
            },
        });
    });

export const cloneMessageBatch = internalMutation
    .input({
        // Copy the row `upToAndIncludingMessageId` names although it failed or was interrupted (the one reply a fork may end at that did not finish).
        copyEndAnyStatus: v.optional(v.boolean()),
        copyUserIdForVectorSearch: v.optional(v.boolean()),
        excludeToolMessages: v.optional(v.boolean()),
        insertAtOrder: v.optional(v.number()),
        // The most file references this transaction links (`FORK_COPY_MAX_FILE_REFS`). Past it the batch copies its leading messages and
        // returns the page rows it left as `remainingIds`, which the caller copies as a `pathMessageIds` batch. Unset: the whole page.
        maxFileRefs: v.optional(v.number()),
        paginationOpts: paginationOptionsValidator,
        // One batch of a branched source's displayed path (`forkPathSlice`, newest first): the batch copies exactly these rows, and
        // `paginationOpts` is not read. Set by `cloneThread`, which resolves the path once for the whole copy.
        pathMessageIds: v.optional(v.array(v.id("messages"))),
        // Set by a caller that must not copy from a trashed chat (`createSideChat`), checked in every batch.
        refuseTrashedSource: v.optional(v.boolean()),
        sourceThreadId: v.id("threads"),
        statuses: v.optional(v.array(vMessageStatus)),
        targetThreadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        upToAndIncludingMessageId: v.optional(v.id("messages")),
    })
    // Without an `.output()` the generated reference returns `unknown`, so the
    // `copyMessages` loop below had to annotate the result by hand and then failed
    // to assign it. Declared, so the caller gets the type from the api.
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            numCopied: v.number(),
            remainingIds: v.optional(v.array(v.id("messages"))),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        // A fork copies content, so a locked source needs its proof. The fork is a
        // NEW thread and gets no lock of its own.
        if (await isLockedWithoutProof(ctx, args.sourceThreadId, args.unlockProof)) {
            throwThreadLocked();
        }

        // A source that starts deletion mid-copy fails the copy (and a trashed one, for a caller that asks: `refuseTrashedSource`), so the caller removes the half-copied fork.
        const source = await ctx.db.get("threads", args.sourceThreadId);

        if (source === null || source.deletingAt !== undefined || (args.refuseTrashedSource === true && source.deleted === true)) {
            throwThreadNotFound();
        }

        const orderOffset = args.insertAtOrder ?? 0;
        // The list cuts by `order` alone — a whole turn. A fork names its last
        // row exactly (`resolveForkEnd`), so a fork at a prompt leaves its reply.
        const lastToCopy = args.upToAndIncludingMessageId ? await ctx.db.get("messages", args.upToAndIncludingMessageId) : null;

        assert(!lastToCopy || lastToCopy.threadId === args.sourceThreadId, "upToAndIncludingMessageId must be a message in the thread");

        // A branched source forks as the path its owner is looking at, written
        // as a straight line: the copy's explicit parents would name source ids.
        // `cloneThread` resolves that path once and hands each batch its own slice of it (`pathMessageIds`): the batch reads those rows
        // and no others, so a thread full of inactive branches costs a batch what its slice does.
        let result: { continueCursor: null | string; isDone: boolean; page: Doc<"messages">[] };
        let activePath: Set<string> | undefined;

        // The two filters are applied below, not passed to the list, which then is one index read: a page the filters empty still lets
        // the copy go on to the next.
        const statuses: ReadonlyArray<string> = args.statuses ?? messageStatuses;
        // `copyEndAnyStatus`: the row `upToAndIncludingMessageId` names is copied when it failed or was interrupted (a fork that ends at
        // such a reply; a reply still being written is never copied), and no other row is: `statuses` is not widened, so an older failed row is left out.
        const isForcedEnd = (row: Doc<"messages">): boolean =>
            args.copyEndAnyStatus === true && row.status === "failed" && row._id === args.upToAndIncludingMessageId;
        const keptByFilters = (row: Doc<"messages">): boolean =>
            (statuses.includes(row.status) || isForcedEnd(row)) && (args.excludeToolMessages !== true || !row.tool);

        if (args.pathMessageIds === undefined) {
            const listed = await listMessagesByThreadIdHandler(ctx, {
                order: "desc",
                paginationOpts: args.paginationOpts,
                threadId: args.sourceThreadId,
                unlockProof: args.unlockProof,
                upToAndIncludingMessageId: args.upToAndIncludingMessageId,
            });

            result = { ...listed, page: listed.page.filter((row) => keptByFilters(row)) };

            const sourceThread = await ctx.db.get("threads", args.sourceThreadId);

            // A caller that copies a branched thread by cursor, with no slice: only this page's rows are placed on the path (a walk from
            // the leaf down to the page's oldest row), never the whole thread's.
            if (sourceThread?.activeLeafMessageId) {
                activePath = await candidatesOnActivePath(ctx, args.sourceThreadId, sourceThread.activeLeafMessageId, result.page, { beyond: "throw" });
            }
        } else {
            assert(args.pathMessageIds.length <= FORK_PATH_SLICE_MAX, "A copy batch takes at most FORK_PATH_SLICE_MAX rows");

            const found = await Promise.all(args.pathMessageIds.map(async (id) => await ctx.db.get("messages", id)));
            const page = found
                .filter((row): row is Doc<"messages"> => row !== null && row.threadId === args.sourceThreadId)
                .filter((row) => keptByFilters(row) && (!lastToCopy || row.order <= lastToCopy.order))
                .toSorted((a, b) => b.order - a.order || b.stepOrder - a.stepOrder);

            result = { continueCursor: null, isDone: true, page };
        }

        const firstMessage = result.page[0];
        const lastMessage = result.page.at(-1);

        // The copies this batch's rows already have in the target, read by the SOURCE row they name. A row's place is no identity: imported
        // consecutive replies can share one (order, stepOrder), and a batch cut by `maxFileRefs` or split into slices would take the
        // second one's turn for the first one's copy.
        const copiedFrom = new Set<string>();

        if (firstMessage && lastMessage) {
            const orders = result.page.map((m) => orderOffset + m.order);
            const [lowest, highest] = [Math.min(...orders), Math.max(...orders)];
            const existing = await mergedStream<Doc<"messages">>(
                [true, false].flatMap((tool) =>
                    messageStatuses.map((status) =>
                        stream(ctx.db)
                            .query<Doc<"messages">>("messages")
                            .withIndex("threadId_status_tool_order_stepOrder", (q) =>
                                q.eq("threadId", args.targetThreadId).eq("status", status).eq("tool", tool).gte("order", lowest).lte("order", highest),
                            ),
                    ),
                ),
                ["order", "stepOrder"],
            ).collect();

            for (const row of existing) {
                if (row.copiedFromMessageId !== undefined) {
                    copiedFrom.add(row.copiedFromMessageId);
                }
            }
        }

        // Each file's count is read, then written back one higher: two copied messages sharing a file would both read the
        // same count and lose an increment, so the file links of a batch are taken one after another.
        let fileLinks: Promise<void> = Promise.resolve();

        const inScope = result.page
            .filter((m) => !activePath || activePath.has(m._id))
            .filter((m) => !lastToCopy || m.order < lastToCopy.order || m.stepOrder <= lastToCopy.stepOrder);
        const candidates = inScope.filter((m) => !copiedFrom.has(m._id));

        // A caller that bounds the file rows of a transaction (`cloneThread`) gets the leading messages whose files fit, and the ids of
        // the page rows left over to hand back. The first message is always taken, so a message with more files than the cap still copies.
        let take = candidates.length;

        if (args.maxFileRefs !== undefined) {
            let fileRefs = 0;

            for (const [at, m] of candidates.entries()) {
                fileRefs += new Set(m.fileIds).size;

                if (at > 0 && fileRefs > args.maxFileRefs) {
                    take = at;
                    break;
                }
            }
        }

        const last = candidates[take - 1];
        const remaining = take < candidates.length && last ? result.page.slice(result.page.indexOf(last) + 1) : [];

        await Promise.all(
            candidates.slice(0, take).map(async (m) => {
                if (m.fileIds) {
                    const { fileIds } = m;

                    fileLinks = fileLinks.then(async () => await changeMessageFiles(ctx, args.targetThreadId, [], fileIds));
                    await fileLinks;
                }

                let embeddingId: VectorTableId | undefined;

                if (m.embeddingId) {
                    const found = await findVectorRow(ctx.db, m.embeddingId);
                    const vector = found?.row as
                        | {
                              model: string;
                              table: string;
                              userId?: string;
                              vector: number[];
                          }
                        | undefined;

                    assert(vector, `Vector ${m.embeddingId} not found`);
                    const dimension = vector.vector.length;

                    validateVectorDimension(dimension);
                    embeddingId = await insertVector(ctx, dimension, {
                        model: vector.model,
                        table: vector.table,
                        threadId: args.targetThreadId,
                        userId: args.copyUserIdForVectorSearch ? vector.userId : undefined,
                        vector: vector.vector,
                    });
                }

                await ctx.db.insert("messages", {
                    ...omit(m as unknown as Doc<"messages">, [
                        "_id",
                        "_creationTime",
                        "threadId",
                        "order",
                        "embeddingId",
                        "parentMessageId",
                        "copiedFromMessageId",
                        "ownHere",
                        "typedHere",
                    ]),
                    copiedFromMessageId: m._id,
                    createdAt: m.createdAt ?? m._creationTime,
                    embeddingId,
                    order: orderOffset + m.order,
                    threadId: args.targetThreadId,
                });
            }),
        );

        // A row skipped because its copy is already there was copied by an earlier batch: it is consumed, but never counted again.
        const alreadyCopied = inScope.filter((m) => copiedFrom.has(m._id) && !remaining.includes(m)).length;

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            numCopied: result.page.length - remaining.length - alreadyCopied,
            ...(remaining.length > 0 && { remainingIds: remaining.map((m) => m._id) }),
        };
    });

export const cloneThread = internalAction
    .input({
        batchSize: v.optional(v.number()),
        copyEndAnyStatus: v.optional(v.boolean()),
        copyUserIdForVectorSearch: v.optional(v.boolean()),
        excludeToolMessages: v.optional(v.boolean()),
        insertAtOrder: v.optional(v.number()),
        limit: v.optional(v.number()),
        refuseTrashedSource: v.optional(v.boolean()),
        sourceThreadId: v.id("threads"),
        statuses: v.optional(v.array(vMessageStatus)),
        targetThreadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        upToAndIncludingMessageId: v.optional(v.id("messages")),
    })
    .output(v.number())
    .action(async ({ args, ctx }) => {
        const { batchSize, limit, ...batchArgs } = args;
        const size = Math.min(Math.max(Math.floor(batchSize ?? DEFAULT_RECENT_MESSAGES), 1), FORK_PATH_SLICE_MAX);

        // Copies rows by id, as slices of a path. A batch whose files pass the per-transaction cap copies what fits and names the rest,
        // which go round again: every round copies at least one message, so the loop ends.
        const copyByIds = async (rowIds: Id<"messages">[]): Promise<number> => {
            let copied = 0;

            for (let at = 0; at < rowIds.length; at += FORK_PATH_SLICE_MAX) {
                let pending = rowIds.slice(at, at + FORK_PATH_SLICE_MAX);

                while (pending.length > 0) {
                    const result: { numCopied: number; remainingIds?: Id<"messages">[] } = await ctx.runMutation(internal.agent.messages.cloneMessageBatch, {
                        ...batchArgs,
                        maxFileRefs: FORK_COPY_MAX_FILE_REFS,
                        paginationOpts: { cursor: null, numItems: pending.length },
                        pathMessageIds: pending,
                    });

                    copied += result.numCopied;
                    pending = result.remainingIds ?? [];
                }
            }

            return copied;
        };

        // A branched source is copied along its displayed path, which is resolved ONCE here (a page of ids at a time) and then handed to
        // the batches in slices, so no batch reads the thread's inactive branches to find out which rows it copies.
        type SlicePage = { branched: boolean; descending?: number; ids: Id<"messages">[]; next: Id<"messages"> | null };
        let first: SlicePage = await ctx.runQuery(internal.agent.branches.forkPathSlice, {
            limit: size,
            threadId: args.sourceThreadId,
            upToAndIncludingMessageId: args.upToAndIncludingMessageId,
        });

        // The descent to the displayed leaf is read a byte budget at a time too: a page that ran out of it holds no ids and names the row
        // it stopped at (`next`) and the steps taken, which the following page continues from. The step ceiling counts across them.
        while (first.descending !== undefined && first.next !== null) {
            first = await ctx.runQuery(internal.agent.branches.forkPathSlice, {
                descentSteps: first.descending,
                fromMessageId: first.next,
                limit: size,
                threadId: args.sourceThreadId,
                upToAndIncludingMessageId: args.upToAndIncludingMessageId,
            });
        }

        if (first.branched) {
            const pathIds: Id<"messages">[] = [...first.ids];
            let { next } = first;

            while (next !== null) {
                const page: { ids: Id<"messages">[]; next: Id<"messages"> | null } = await ctx.runQuery(internal.agent.branches.forkPathSlice, {
                    fromMessageId: next,
                    limit: size,
                    threadId: args.sourceThreadId,
                    upToAndIncludingMessageId: args.upToAndIncludingMessageId,
                });

                pathIds.push(...page.ids);
                next = page.next;
            }

            let copied = 0;

            let at = 0;

            while (at < pathIds.length && copied < (limit ?? Infinity)) {
                // Trimmed to what the limit still allows, so the count never passes it (the unbranched path below keeps to it too). The
                // next slice starts after the ids handed over, not after a full window: a batch can copy fewer rows than it was given.
                const slice = pathIds.slice(at, at + Math.min(size, (limit ?? Infinity) - copied));

                copied += await copyByIds(slice);
                at += slice.length;
            }

            return copied;
        }

        let cursor: string | null = null;
        let copiedSoFar = 0;

        while (copiedSoFar < (limit ?? Infinity)) {
            const numberToCopy = Math.min(batchSize ?? DEFAULT_RECENT_MESSAGES, limit ?? Infinity - copiedSoFar);
            // Annotated because `cursor` below is fed from `result.continueCursor`,
            // which makes the inference circular ("implicitly has type 'any'").
            const result: { continueCursor: null | string; isDone: boolean; numCopied: number; remainingIds?: Id<"messages">[] } = await ctx.runMutation(
                internal.agent.messages.cloneMessageBatch,
                {
                    ...batchArgs,
                    maxFileRefs: FORK_COPY_MAX_FILE_REFS,
                    paginationOpts: {
                        cursor,
                        numItems: numberToCopy,
                    },
                },
            );

            copiedSoFar += result.numCopied;

            if (result.remainingIds) {
                copiedSoFar += await copyByIds(result.remainingIds);
            }

            cursor = result.continueCursor;

            if (result.isDone) {
                break;
            }
        }

        return copiedSoFar;
    });

/** The most rows one message list call returns. A longer thread is read by its cursor. */
export const MESSAGE_PAGE_MAX_ROWS = 500;

export const listMessagesByThreadIdArgs = {
    excludeToolMessages: v.optional(v.boolean()),
    order: v.union(v.literal("asc"), v.literal("desc")),
    paginationOpts: v.optional(paginationOptionsValidator),
    statuses: v.optional(v.array(vMessageStatus)),
    threadId: v.id("threads"),
    unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    upToAndIncludingMessageId: v.optional(v.id("messages")),
};

/**
 * Drops the rows that sit in a LOCKED thread from search and fetch results.
 * Applied where rows become hits, so text and vector hits both pass through it.
 * A cross-thread search (no `scope.threadId`) never keeps a locked row, even
 * with a proof. A thread-scoped search keeps its rows only when the proof opens
 * THAT thread.
 */
const withoutLockedThreads = async <M extends { threadId: string }>(
    context: Pick<QueryContext, "db">,
    rows: M[],
    scope: { threadId?: Id<"threads">; unlockProof: string | null | undefined },
): Promise<M[]> => {
    if (rows.length === 0) {
        return rows;
    }

    const db = systemDb(context);
    const { page: threads } = await db.threads.findMany({
        where: { _id: { in: [...new Set(rows.map((row) => row.threadId))] as Id<"threads">[] } },
    });
    const locked = threads.filter((thread) => isThreadLocked(thread));

    if (locked.length === 0) {
        return rows;
    }

    const closed = new Set<string>();

    for (const thread of locked) {
        const opened = scope.threadId === thread._id && (await isUnlockProofValid(db, thread, thread.userId ?? "", scope.unlockProof, Date.now()));

        if (!opened) {
            closed.add(thread._id as string);
        }
    }

    return rows.filter((row) => !closed.has(row.threadId));
};

export const listMessagesByThreadId = query
    .input(listMessagesByThreadIdArgs)
    .output(v.from(vPaginationResult(vMessageDocument)))
    .query(async ({ args, ctx }) => {
        // Owner or unexpired invitee only — see `thread-read-access.ts` for why
        // `isPublic` is not a grant on these raw rows.
        const identity = await getAuthUserIdentity(ctx);
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity?.userId, args.unlockProof);

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        if (access?.kind !== "full") {
            return { continueCursor: "" as string, isDone: true, page: [] };
        }

        const messages = await listMessagesByThreadIdHandler(ctx, args);
        const isOwner = access.thread.userId === identity?.userId;
        // A masked row (`maskOwner`) is restored only for its own author, with that person's terms on this shard. An impersonating
        // session reads no person's terms (`getSensitiveTerms` refuses it too), so it gets the label.
        const session = identity ? await getSession(ctx, identity.sessionId) : null;
        const viewer = identity && !session?.impersonatedBy ? identity.userId : null;
        const page = rowsForViewer(await viewRowsFor(ctx, viewer, messages.page as unknown as Doc<"messages">[]), identity?.userId ?? null);

        const shown = (item: Doc<"messages">) => {
            const row = publicMessage(isOwner ? item : withoutSwitchIds(item));

            return access.via === "organization" ? orgReaderMessageRow(row) : row;
        };

        return { ...messages, page: page.map((item) => shown(item)) };
    });

/**
 * Server-side twin of `listMessagesByThreadId`, with NO caller check.
 *
 * For code that has already authorized the thread — the agent loop, context
 * search, the GDPR export. Those often run with no user identity at all
 * (scheduled actions, workflow steps), where the public query answers an empty
 * page — which is how GDPR exports shipped without a single message.
 */
export const listMessagesByThreadIdInternal = internalQuery
    .input({
        ...listMessagesByThreadIdArgs,
        /** The person whose run's model reads these rows: another person's masked row reads the label (`labelOthersRows`). */
        forRunOf: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(vPaginationResult(vMessageDocument)))
    .query(async ({ args: { forRunOf, ...args }, ctx }) => {
        const messages = await listMessagesByThreadIdHandler(ctx, args);
        const rows = messages.page as unknown as Doc<"messages">[];

        const shown = forRunOf === undefined ? rows : labelOthersRows(await withholdOwnerOnlyParts(ctx, forRunOf, rows), forRunOf);

        return { ...messages, page: shown.map((item) => publicMessage(item)) };
    });

/**
 * Direct handler for listing messages by thread ID.
 * Exported for use by hot-path queries (e.g. getThreadUIMessages) that need
 * to bypass the runQuery overhead (argument/return validation against vMessageDoc).
 *
 * `options.lockVerified` is ONLY for a caller that already ran
 * `resolveThreadReadAccess` (or the same check) for this exact thread and
 * proof in the same transaction and admitted it: it skips the re-read of the
 * thread row and passcode here. Every other caller leaves it unset and keeps
 * the default fail-closed lock check.
 */
export const listMessagesByThreadIdHandler = async (
    context: QueryContext,
    args: InferArgs<typeof listMessagesByThreadIdArgs>,
    options?: { lockVerified?: true },
): Promise<PaginationResult<Doc<"messages">>> => {
    if (options?.lockVerified !== true && (await isLockedWithoutProof(context, args.threadId, args.unlockProof))) {
        return { continueCursor: "", isDone: true, page: [] };
    }

    return await listMessagesPage(context, args);
};

/**
 * The page read itself, with NO lock check. Only for a caller that has already
 * admitted the run under the thread's lock state (`listMessagesByThreadIdAdmitted`).
 */
const listMessagesPage = async (context: QueryContext, args: InferArgs<typeof listMessagesByThreadIdArgs>): Promise<PaginationResult<Doc<"messages">>> => {
    const statuses = args.statuses ?? messageStatuses;
    const last = args.upToAndIncludingMessageId && (await context.db.get("messages", args.upToAndIncludingMessageId));

    assert(!last || last.threadId === args.threadId, "upToAndIncludingMessageId must be a message in the thread");
    const order = args.order ?? "desc";
    const { cursor, numItems, ...pinned } = args.paginationOpts ?? { cursor: null, numItems: DEFAULT_RECENT_MESSAGES };
    // One call never reads a thread whole, whatever a caller asks for: the page is short and the cursor goes on.
    const pageRows = Math.min(numItems, MESSAGE_PAGE_MAX_ROWS);

    // Every status and both tool flags (the message list itself) is one index scan with a native cursor.
    if (args.excludeToolMessages !== true && messageStatuses.every((status) => statuses.includes(status))) {
        const messages = await admittedThreadDb(context, args.threadId)
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) =>
                last ? q.eq("threadId", args.threadId).lte("order", last.order) : q.eq("threadId", args.threadId),
            )
            .order(order)
            .paginate({ ...pinned, cursor, numItems: pageRows });

        if (messages.page.length === 0) {
            messages.isDone = true;
        }

        return messages;
    }

    return await filteredMessagesPage(context, {
        cursor,
        numItems: pageRows,
        order,
        statuses: messageStatuses.filter((status) => statuses.includes(status)),
        threadId: args.threadId,
        tools: args.excludeToolMessages === true ? [false] : [true, false],
        ...(last && { upToOrder: last.order }),
    });
};

export const getMessagesByIds = internalQuery
    .input({
        messageIds: v.array(v.id("messages")),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(v.array(v.union(v.null(), vMessageDocument))))
    .query(async ({ args, ctx }) => await readMessagesByIds(ctx, { ...args, unlockProof: args.unlockProof }));

/** `getMessagesByIds`'s read: a locked chat's rows come back null unless the proof for `threadId` is valid. */
export const readMessagesByIds = async (
    ctx: Pick<QueryContext, "db">,
    args: { messageIds: Id<"messages">[]; threadId?: Id<"threads">; unlockProof: string | undefined },
): Promise<(ReturnType<typeof publicMessage> | null)[]> => {
    const rows = await Promise.all(args.messageIds.map((id) => ctx.db.get("messages", id)));
    const found = rows.filter((m): m is Doc<"messages"> => m !== null);
    const unlocked = await withoutLockedThreads(ctx, found, { threadId: args.threadId, unlockProof: args.unlockProof });
    const visible = new Set(unlocked.map((m) => m._id));

    return rows.map((m) => (m && visible.has(m._id) ? publicMessage(m) : null));
};

/**
 * Recent messages for a RUN ALREADY ADMITTED under the thread's lock state: its
 * stream was started with a valid proof, or after the lock (`streamRunThread`,
 * `lockedAfterCreation`). Internal only. Callers are the background run and the
 * group turn, which pass `admittedRun` to the agent (`agent/client/search.ts`).
 * A client-reachable read never comes here.
 */
export const listMessagesByThreadIdAdmitted = internalQuery
    .input({
        ...listMessagesByThreadIdArgs,
        /** The person whose run's model reads these rows: another person's masked row reads the label (`labelOthersRows`). */
        forRunOf: v.optional(v.string().max(MAX_LENGTH.id)),
        /**
         * The person the rows are read for, as `listMessagesByThreadId` reads them (`viewRowsFor`): a shared thread's masked row is
         * restored for its own author and labelled for anyone else. Absent, rows come as stored, which is what the model's reads want.
         */
        viewer: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(vPaginationResult(vMessageDocument)))
    .query(async ({ args: { forRunOf, viewer, ...args }, ctx }) => {
        const messages = await listMessagesPage(ctx, args);
        const rows = messages.page as unknown as Doc<"messages">[];
        const viewed = viewer === undefined ? rows : await viewRowsFor(ctx, viewer, rows);

        const shown = forRunOf === undefined ? viewed : labelOthersRows(await withholdOwnerOnlyParts(ctx, forRunOf, viewed), forRunOf);

        return { ...messages, page: shown.map((item) => publicMessage(item)) };
    });

/**
 * Raw rows for SERVER code that decides the thread's access itself: a background
 * run admitted by its stream (`streamRunThread`), or an edit, regenerate, media
 * or abort path that runs the lock gate on the thread right after this read.
 * Internal only, never a client surface. `getMessagesByIds` above is the
 * filtered read: it hides a locked thread's rows unless a proof is passed.
 */
export const getMessagesByIdsUnfiltered = internalQuery
    .input({ messageIds: v.array(v.id("messages")) })
    .output(v.from(v.array(v.union(v.null(), vMessageDocument))))
    .query(async ({ args, ctx }) => {
        const rows = await Promise.all(args.messageIds.map((id) => ctx.db.get("messages", id)));

        return rows.map((m) => (m ? publicMessage(m) : null));
    });

export const searchMessages = internalAction
    .input({
        embedding: v.optional(v.array(v.number())),
        embeddingModel: v.optional(v.string()),
        limit: v.number(),
        messageRange: v.optional(v.object({ after: v.number(), before: v.number() })),
        searchAllMessagesForUserId: v.optional(v.string()),
        targetMessageId: v.optional(v.id("messages")),
        text: v.optional(v.string()),
        textSearch: v.optional(v.boolean()),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        vectorScoreThreshold: v.optional(v.number()),
        vectorSearch: v.optional(v.boolean()),
    })
    .output(v.from(v.array(vMessageDocument)))
    .action(async ({ args, ctx }) => {
        assert(args.searchAllMessagesForUserId || args.threadId, "Specify userId or threadId");
        const { limit } = args;
        let textSearchMessages: MessageDoc[] | undefined;

        if (args.textSearch) {
            ({ messages: textSearchMessages } = await ctx.runQuery(internal.agent.messages.textSearch, {
                limit,
                searchAllMessagesForUserId: args.searchAllMessagesForUserId,
                targetMessageId: args.targetMessageId,
                text: args.text,
                threadId: args.threadId,
                unlockProof: args.unlockProof,
            }));
        }

        if (args.vectorSearch) {
            let { embedding } = args;
            let model = args.embeddingModel;

            if (!embedding && args.targetMessageId) {
                const target = await ctx.runQuery(internal.agent.messages.getMessageSearchFields, {
                    messageId: args.targetMessageId,
                    unlockProof: args.unlockProof,
                });

                assert(target, "Target message embedding not found.");
                embedding = target.embedding;
                model = target.embeddingModel;
            }

            assert(embedding && model, "Embedding missing");
            const dimension = embedding.length;

            validateVectorDimension(dimension);
            const searchedVectors = await searchVectors(ctx, embedding, {
                dimension,
                limit,
                model,
                searchAllMessagesForUserId: args.searchAllMessagesForUserId,
                table: "messages",
                threadId: args.threadId,
            });
            const vectors = searchedVectors.filter((vector) => vector._score > (args.vectorScoreThreshold ?? 0));

            const k = 10;
            const textEmbeddingIds = textSearchMessages?.map((m) => m.embeddingId);
            const vectorScores = vectors
                .map((vector, i) => {
                    return {
                        id: vector._id,
                        score: 1 / (i + k) + 1 / ((textEmbeddingIds?.indexOf(vector._id) ?? Infinity) + k),
                    };
                })
                .toSorted((a, b) => b.score - a.score);
            const embeddingIds = vectorScores.slice(0, limit).map((vector) => vector.id);
            const messages: MessageDoc[] = await ctx.runQuery(internal.agent.messages._fetchSearchMessages, {
                beforeMessageId: args.targetMessageId,
                embeddingIds,
                limit,
                messageRange: args.messageRange ?? DEFAULT_MESSAGE_RANGE,
                searchAllMessagesForUserId: args.searchAllMessagesForUserId,
                textSearchMessages: textSearchMessages?.filter((m) => !embeddingIds.includes(m.embeddingId! as VectorTableId)),
                threadId: args.threadId,
                unlockProof: args.unlockProof,
            });

            return messages;
        }

        return textSearchMessages?.flat() ?? [];
    });

export const _fetchSearchMessages = internalQuery
    .input({
        beforeMessageId: v.optional(v.id("messages")),
        embeddingIds: v.array(vVectorId),
        limit: v.number(),
        messageRange: v.object({ after: v.number(), before: v.number() }),
        searchAllMessagesForUserId: v.optional(v.string()),
        textSearchMessages: v.optional(v.array(vMessageDocument)),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(v.array(vMessageDocument)))
    .query(async ({ args, ctx }) => {
        const beforeMessage = args.beforeMessageId && (await ctx.db.get("messages", args.beforeMessageId));
        const { searchAllMessagesForUserId, threadId } = args;

        assert(searchAllMessagesForUserId || threadId, "Specify searchAllMessagesForUserId or threadId to search");
        const matchedMessages = await Promise.all(
            args.embeddingIds.map((embeddingId) =>
                ctx.db
                    .query("messages")
                    .withIndex("embeddingId_threadId", (q) =>
                        searchAllMessagesForUserId ? q.eq("embeddingId", embeddingId) : q.eq("embeddingId", embeddingId).eq("threadId", threadId!),
                    )
                    .filter(
                        (document) =>
                            document.status === "success" &&
                            (searchAllMessagesForUserId ? document.userId === searchAllMessagesForUserId : document.threadId === threadId),
                    )
                    .first(),
            ),
        );
        let messages: MessageDoc[] = matchedMessages
            .filter(
                (m): m is Doc<"messages"> =>
                    m !== undefined &&
                    m !== null &&
                    !m.tool &&
                    (!beforeMessage || m.order < beforeMessage.order || (m.order === beforeMessage.order && m.stepOrder < beforeMessage.stepOrder)),
            )
            .map((item) => publicMessage(item));

        messages.push(...(args.textSearchMessages ?? []));
        messages = await withoutLockedThreads(ctx, sorted(messages), { threadId, unlockProof: args.unlockProof });
        messages = messages.slice(0, args.limit);

        if (!threadId) {
            return messages;
        }

        const included: Record<string, Set<number>> = {};

        for (const m of messages) {
            const searchId = m.threadId ?? m.userId!;

            included[searchId] ??= new Set();

            const seenOrders = included[searchId];

            seenOrders.add(m.order!);
        }

        const ranges: Record<string, Doc<"messages">[]> = {};
        const { after, before } = args.messageRange;

        for (const m of messages) {
            const searchId = m.threadId ?? m.userId!;
            const order = m.order!;
            let includedSet = included[searchId];

            if (!includedSet) {
                includedSet = new Set();
                included[searchId] = includedSet;
            }

            let earliest = order - before;
            let latest = order + after;

            for (; earliest <= latest; earliest += 1) {
                if (!includedSet.has(earliest)) {
                    break;
                }
            }

            for (; latest >= earliest; latest -= 1) {
                if (!includedSet.has(latest)) {
                    break;
                }
            }

            for (let i = earliest; i <= latest; i += 1) {
                includedSet.add(i);
            }

            if (earliest !== latest) {
                const surrounding = await ctx.db
                    .query("messages")
                    .withIndex("threadId_status_tool_order_stepOrder", (q) =>
                        q
                            .eq("threadId", m.threadId as Id<"threads">)
                            .eq("status", "success")
                            .eq("tool", false)
                            .gte("order", earliest)
                            .lte("order", latest),
                    )
                    .take(20);

                ranges[searchId] ??= [];

                const range = ranges[searchId];

                range.push(...surrounding);
            }
        }

        for (const r of Object.values(ranges).flat()) {
            if (messages.every((m) => m._id !== r._id)) {
                messages.push(publicMessage(r));
            }
        }

        return sorted(messages);
    });

/** The matches, and whether a larger `limit` could return more (for callers that widen the window). */
export const textSearch = internalQuery
    .input({
        limit: v.number(),
        searchAllMessagesForUserId: v.optional(v.string()),
        targetMessageId: v.optional(v.id("messages")),
        text: v.optional(v.string()),
        threadId: v.optional(v.id("threads")),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ filled: v.boolean(), messages: v.from(v.array(vMessageDocument)) }))
    .query(async ({ args, ctx }) => {
        assert(args.searchAllMessagesForUserId || args.threadId, "Specify userId or threadId");
        const targetMessage = args.targetMessageId && (await ctx.db.get("messages", args.targetMessageId));
        const order = targetMessage?.order;
        const text = capSearchTerms(args.text || targetMessage?.text || "");

        if (!text) {
            console.warn("No text to search", targetMessage, args.text);

            return { filled: false, messages: [] };
        }

        const messages = await ctx.db
            .query("messages")
            .withSearchIndex("text_search", (q) =>
                args.searchAllMessagesForUserId
                    ? q.search("text", text).eq("userId", args.searchAllMessagesForUserId)
                    : q.search("text", text).eq("threadId", args.threadId!),
            )
            .filter((document) => document.tool === false && (order ? document.order <= order : true))
            .take(args.limit);

        const visible = await withoutLockedThreads(ctx, messages, { threadId: args.threadId, unlockProof: args.unlockProof });

        return {
            filled: messages.length >= args.limit,
            messages: visible
                .filter((m) => !targetMessage || m.order < targetMessage.order || (m.order === targetMessage.order && m.stepOrder < targetMessage.stepOrder))
                .map((item) => publicMessage(item)),
        };
    });

/**
 * The caller's typed prompts that match `text`, from `typed_text_search`: only the words a person typed into a user row
 * (`typedText`), never an attachment, a quote, a reply or a tool row. Locked threads are dropped (no proof is passed).
 * `filled` says the index had at least `limit` hits, so a match past them may be missing.
 */
export const typedTextSearch = internalQuery
    .input({ limit: v.number(), text: v.string().max(MAX_LENGTH.long), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.object({ filled: v.boolean(), messages: v.from(v.array(vTypedPromptRow)) }))
    .query(async ({ args, ctx }) => {
        const messages = await ctx.db
            .query("messages")
            .withSearchIndex("typed_text_search", (q) => q.search("typedText", args.text).eq("userId", args.userId))
            .take(args.limit);
        const visible = await withoutLockedThreads(ctx, messages, { unlockProof: undefined });

        return { filled: messages.length >= args.limit, messages: visible.map((item) => typedPromptRowOf(item)) };
    });

/** Rows read from a thread's start to find what its person typed first: past a reply or two, a chat has said what it is about. */
const OPENING_ROWS_READ = 12;

/**
 * The words `userId` typed near the start of a thread, oldest first (`vTypedPromptRow`), so a search can say what a chat it
 * found by another way is about. Raw like `typedPromptRow`: the caller checks the thread. Internal only.
 */
export const openingTypedPrompts = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.from(v.array(vTypedPromptRow)))
    .query(async ({ args, ctx }) => {
        const messages = await ctx.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", args.threadId).eq("status", "success").eq("tool", false))
            .take(OPENING_ROWS_READ);

        return messages.filter((message) => message.userId === args.userId && message.typedText !== undefined).map((message) => typedPromptRowOf(message));
    });

/**
 * One message as the prompt search reads it (`vTypedPromptRow`), or `null` when there is none. Raw like
 * `getMessagesByIdsUnfiltered`: the caller (`chat/functions.ts#currentSentPrompt`) checks the owner and the thread's lock
 * itself. Internal only.
 */
export const typedPromptRow = internalQuery
    .input({ messageId: v.id("messages") })
    .output(v.from(v.union(v.null(), vTypedPromptRow)))
    .query(async ({ args, ctx }) => {
        const message = await ctx.db.get("messages", args.messageId);

        return message ? typedPromptRowOf(message) : null;
    });

export const getMessageSearchFields = internalQuery
    .input({
        messageId: v.id("messages"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.object({
            embedding: v.optional(v.array(v.number())),
            embeddingModel: v.optional(v.string()),
            text: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const message = await ctx.db.get("messages", args.messageId);

        if (message && (await isLockedWithoutProof(ctx, message.threadId, args.unlockProof))) {
            return { embedding: undefined, embeddingModel: undefined, text: undefined };
        }

        const text = message?.text;
        let embedding;
        let embeddingModel;

        if (message?.embeddingId) {
            const found = await findVectorRow(ctx.db, message.embeddingId);
            const target = found?.row as { model: string; vector: number[] } | undefined;

            embedding = target?.vector;
            embeddingModel = target?.model;
        }

        return {
            embedding,
            embeddingModel,
            text: text ?? undefined,
        };
    });
