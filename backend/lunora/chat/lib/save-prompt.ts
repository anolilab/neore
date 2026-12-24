import type { ModelMessage } from "ai";

import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { addMessagesHandler } from "../../agent/messages";
import { agentNameFor } from "./get-agent";
import { serializeMessage } from "../../agent/mapping";
import { vMessageWithMetadata } from "../../agent/validators";
import { parse } from "../../lib/validators";

/**
 * A user's prompt, saved in the CALLER's transaction: the row `agent.saveMessage` writes, without its nested
 * `addMessages` mutation, which would commit on its own. `/chat/start` saves through this, so the thread, the prompt and
 * the send's claim (`chat/start-claim.ts`) commit together or not at all.
 */
export const savePromptInTransaction = async (
    ctx: MutationCtx,
    {
        content,
        fileIds,
        fromUser,
        linkIssues,
        maskOwner,
        model,
        parentId,
        threadId,
        userId,
    }: {
        /** AI SDK user content parts, as the HTTP action built them. */
        content: Extract<ModelMessage, { role: "user" }>["content"];
        fileIds?: string[];
        /** A person sent it into an existing thread (`threads.lastUserMessageAt`). */
        fromUser?: boolean;
        /** As `addMessages.linkIssues`: a new thread's first send, which is no reply. */
        linkIssues?: boolean;
        /** The person whose terms masked `content` (a shared thread's prompt, `sharedBatchMaskFor`); stamped on the row. */
        maskOwner?: string;
        /** The run's model: the prompt is stamped with the agent name an agent client would give it (`agentNameFor`). */
        model: string;
        parentId?: string;
        threadId: string;
        /**
         * Who sent it, when that may not be the thread's owner: a collaborator's prompt in a shared chat names them, so
         * nothing reads it as the owner's words (`vault/site-login-turn.ts#pathRowRefusal`, Restore to input). Absent,
         * the thread's owner.
         */
        userId?: string;
    },
): Promise<string> => {
    // Serialized as `saveMessages` does.
    const { fileIds: inlineFileIds, message } = await serializeMessage(ctx, { content, role: "user" });
    const allFileIds = [...(fileIds ?? []), ...(inlineFileIds ?? [])];
    const { messages } = await addMessagesHandler(ctx, {
        agentName: await agentNameFor(model),
        ...(fromUser === true && { fromUser: true }),
        ...(linkIssues !== undefined && { linkIssues }),
        messages: [parse(vMessageWithMetadata, { message, ...(allFileIds.length > 0 && { fileIds: allFileIds }) }) as never],
        ...(parentId !== undefined && { promptMessageId: parentId as Id<"messages"> }),
        threadId: threadId as Id<"threads">,
        ...(userId !== undefined && { userId }),
        ...(maskOwner !== undefined && { maskOwner }),
    });
    const saved = messages.at(-1);

    if (!saved) {
        throw new Error("The prompt was not saved");
    }

    return saved._id;
};
