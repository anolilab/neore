/**
 * What Neore's own tools let a coding agent on the person's computer read of their chats (`acp/own-tools.ts`): what the person
 * TYPED, never a reply, as the cloud's past-chat search reads it. Another person's words can sit in the owner's rows in many ways (a
 * chat shared once, a guest's note, a teammate's steer, a copy of someone's chat, a trigger's quote, an admin's text, forwarded
 * quotes), and a reply can repeat any of them, so a read stands on positive evidence only. Every read is for the VERIFIED device's
 * owner, from the chat the agent's session belongs to, and a chat is readable only when all of these hold:
 *
 * - it is the owner's and nobody else's text can be in it now (`isDeviceEligibleThread`: not shared with a person or an
 *   organization, not public, not a group chat, not a messenger conversation);
 * - it is a chat a person types into (`isTypedChatKind`: no sub-agent, worker, task, trigger, eval, pull request or messenger chat,
 *   and no untagged chat: a copy, an import, a branch or a side chat);
 * - its first row is a prompt the owner typed. A chat is named by the start of that prompt, never by its stored title, which a
 *   grantee may have renamed or a model may have written from someone else's words;
 * - it is not locked, trashed, temporary, or being deleted;
 * - it is in the same space as the agent's chat (the same organization, or both personal);
 * - the computer's project scope admits it, as it would a device tool in that chat.
 *
 * A chat that fails any of them reads exactly as one that does not exist. A read returns only the words `quotableTypedText` gives
 * for the owner's own saved rows. A chat that runs on a computer, the agent's or another of the owner's, gives less: only the prompts
 * marked as typed by the owner (`messages.typedHere`; a repository's hook or an imported transcript can write a prompt there, and rows
 * from before the mark have none), and never a reply, which can repeat whatever its run read on that computer. The agent's own chat must be
 * the owner's alone and not a sub-agent's or worker's: such a chat reports to a lead chat, which may be shared after the worker started.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { readActivePathBounded } from "../agent/active-path";
import { holdsOnlyOwnersWords } from "../agent/others-words";
import { quotableTypedText } from "../agent/thread-summary-logic";
import { MAX_SENSITIVE_TERM_LENGTH } from "../chat/lib/sensitive-terms";
import { isChildRunThread, isTypedChatKind } from "../chat/lib/typed-chat-kind";
import { loadEligibleThread } from "../devices/internal";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { isThreadLocked } from "../lib/thread-lock";
import { isLeadAgentName } from "../vault/site-login-turn";
import { MAX_LENGTH } from "../lib/validators";
import { isHostRunThread } from "./lib/host-thread";

/** Chats one list call may name. */
export const MAX_LISTED_CHATS = 50;

/** Prompts one read may return, newest first from the end of the chat. */
export const MAX_READ_MESSAGES = 50;

/** One message's text is cut here, and a read stops adding messages once their text passes the budget. */
export const MESSAGE_MAX_CHARS = 4000;
export const READ_BUDGET_CHARS = 60_000;

export const CHAT_TITLE_MAX_CHARS = 200;

/** Text is cut this much later here and to its limit only once the person's terms are masked, so no term is cut in half before. */
const MASK_MARGIN = MAX_SENSITIVE_TERM_LENGTH;

/** A text cut late enough for masking; `cut` says its end was dropped. */
interface ForMasking {
    cut: boolean;
    text: string;
}

const forMasking = (text: string, max: number): ForMasking =>
    text.length > max + MASK_MARGIN ? { cut: true, text: text.slice(0, max + MASK_MARGIN) } : { cut: false, text };

/**
 * A masked text cut to `max`. When the read dropped its end, the last `MASK_MARGIN` characters go too: a term cut in half there was not
 * masked, is shorter than the margin, and masking other terms may have moved it back inside `max`.
 */
export const finishCut = (masked: string, cut: boolean, max: number): string => {
    const kept = cut ? masked.slice(0, Math.max(0, masked.length - MASK_MARGIN)) : masked;

    return cut || kept.length > max ? `${kept.slice(0, max)}…` : kept;
};

/**
 * The text parts of a finished reply of the chat's own model, joined; never its reasoning, tool calls or files. `undefined` for any other
 * row: a sub-agent's or worker's report, a coding agent's result, a side answer or a group speaker's row names another writer
 * (`isLeadAgentName`).
 */
const replyText = (row: Doc<"messages">, ownerId: string): string | undefined => {
    const message = row.message as { content?: unknown; role?: string } | undefined;

    if (message?.role !== "assistant" || row.status !== "success" || row.tool || row.userId !== ownerId || !isLeadAgentName(row.agentName)) {
        return undefined;
    }

    if (row.maskOwner !== undefined && row.maskOwner !== ownerId) {
        return undefined;
    }

    if (typeof message.content === "string") {
        return message.content.trim() || undefined;
    }

    const parts: unknown[] = Array.isArray(message.content) ? message.content : [];

    return (
        parts
            .flatMap((part) => textOfPart(part))
            .join("\n\n")
            .trim() || undefined
    );
};

const textOfPart = (part: unknown): string[] => {
    const { text, type } = (part ?? {}) as { text?: unknown; type?: unknown };

    return type === "text" && typeof text === "string" ? [text] : [];
};

/**
 * The words of a saved row the owner provably typed, else `undefined`: a successful user row of theirs, masked with no one else's
 * terms, whose `typedText` `quotableTypedText` lets be quoted as theirs (no guest's note, no not-typed mark, no app-written or
 * outside agent's text, no goal round, no other author). In a chat on a computer the row must also be marked as typed.
 */
const ownerTypedText = (row: Doc<"messages">, thread: Doc<"threads">, ownerId: string): string | undefined => {
    if (isHostRunThread(thread) && row.typedHere !== true) {
        return undefined;
    }

    if ((row.message as { role?: string } | undefined)?.role !== "user" || row.status !== "success" || row.tool) {
        return undefined;
    }

    if (row.userId !== ownerId || (row.maskOwner !== undefined && row.maskOwner !== ownerId)) {
        return undefined;
    }

    return quotableTypedText(row, ownerId)?.trim() || undefined;
};

type Reader = Pick<QueryCtx, "db">;

interface AgentScope {
    agentThread: Doc<"threads">;
    device: Doc<"devices">;
}

/** The agent's own chat and the computer, both the owner's; `null` when either is not. */
const agentScopeOf = async (ctx: Reader, userId: string, deviceId: string, agentThreadId: string): Promise<AgentScope | null> => {
    const threadId = ctx.db.normalizeId("threads", agentThreadId);
    const machineId = ctx.db.normalizeId("devices", deviceId);

    if (threadId === null || machineId === null) {
        return null;
    }

    const [agentThread, device] = await Promise.all([
        loadEligibleThread(ctx, threadId, userId),
        ctx.db.devices.findFirst({ where: { _id: machineId, userId } }),
    ]);

    return agentThread && device && !isThreadLocked(agentThread) && !isChildRunThread(agentThread) ? { agentThread, device } : null;
};

interface ReadableChat {
    /** The owner's typed words of the chat's first row, which name it. */
    opening: string;
    thread: Doc<"threads">;
}

/** The chat and its opening words when the rules at the top of this file let the agent read it, else `null`. */
const readableChat = async (ctx: Reader, userId: string, scope: AgentScope, chatId: string): Promise<ReadableChat | null> => {
    const threadId = ctx.db.normalizeId("threads", chatId);
    const thread = threadId === null ? null : await loadEligibleThread(ctx, threadId, userId);

    if (
        thread === null ||
        !isTypedChatKind(thread) ||
        isThreadLocked(thread) ||
        thread.deleted === true ||
        thread.isTemporary === true ||
        thread.deletingAt !== undefined
    ) {
        return null;
    }

    // `||`, not `??`: a chat moved out of an organization keeps `organizationId: ""`.
    if ((thread.organizationId || "") !== (scope.agentThread.organizationId || "")) {
        return null;
    }

    const project = await resolveThreadProject(ctx, thread, userId, [scope.device]);

    if (!isDeviceInScope(scope.device, project)) {
        return null;
    }

    // Anything but the owner's typed words in the first row, and the chat is not read at all.
    const first = await ctx.db.messages.findFirst({ orderBy: [{ order: "asc" }, { stepOrder: "asc" }], where: { threadId: thread._id } });
    const opening = first === null ? undefined : ownerTypedText(first, thread, userId);

    return opening === undefined ? null : { opening, thread };
};

/** The chat's name for the agent: the start of the owner's first prompt. */
const titleOf = (opening: string): { title: string; titleCut: boolean } => {
    const { cut, text } = forMasking(opening, CHAT_TITLE_MAX_CHARS);

    return { title: text, titleCut: cut };
};

const vScopeArgs = {
    agentThreadId: v.string().max(MAX_LENGTH.id),
    deviceId: v.string().max(MAX_LENGTH.id),
    userId: v.string().max(MAX_LENGTH.id),
};

const vListedChat = v.object({
    id: v.string(),
    startedAt: v.number(),
    title: v.string(),
    titleCut: v.boolean(),
});

/**
 * One page of the owner's chats in the agent's space, newest first by when each was started, less those the agent may not read. A page
 * can come back shorter than `limit`; `nextCursor` goes on from where it ended. Empty when the agent's chat or the computer is not the owner's.
 */
export const listChatsForAgent = internalQuery
    .input({ ...vScopeArgs, cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), limit: v.number().int().min(1).max(MAX_LISTED_CHATS) })
    .output(v.object({ chats: v.array(vListedChat), nextCursor: v.union(v.string(), v.null()) }))
    .query(async ({ args, ctx }) => {
        const scope = await agentScopeOf(ctx, args.userId, args.deviceId, args.agentThreadId);

        if (scope === null) {
            return { chats: [], nextCursor: null };
        }

        // The agent's space as `readableChat` judges it: an organization's chats, or the personal ones (unset, or `""` once moved out).
        const organizationId = scope.agentThread.organizationId || null;
        const page = await ctx.db.threads.findMany({
            cursor: args.cursor,
            limit: args.limit,
            orderBy: [{ _creationTime: "desc" }],
            where:
                organizationId === null
                    ? { OR: [{ organizationId: { isNull: true } }, { organizationId: "" }], userId: args.userId }
                    : { organizationId, userId: args.userId },
        });
        const chats = await Promise.all(page.page.map(async (row) => await readableChat(ctx, args.userId, scope, row._id as string)));

        return {
            chats: chats.flatMap((chat) =>
                chat === null ? [] : [{ id: chat.thread._id as string, startedAt: chat.thread._creationTime, ...titleOf(chat.opening) }],
            ),
            nextCursor: page.isDone ? null : (page.continueCursor ?? null),
        };
    });

const vReadMessage = v.object({ at: v.number(), cut: v.boolean(), role: v.union(v.literal("assistant"), v.literal("user")), text: v.string() });

/**
 * The last messages of one readable chat, oldest first, on the path the owner is looking at: what the owner typed, and the replies only
 * when the chat runs in the cloud and holds its owner's words alone (`holdsOnlyOwnersWords`: stamped when the owner started it and never
 * marked since). `null` when it is not readable.
 */
export const readChatForAgent = internalQuery
    .input({ ...vScopeArgs, chatId: v.string().max(MAX_LENGTH.id), limit: v.number().int().min(1).max(MAX_READ_MESSAGES) })
    .output(
        v.union(
            v.null(),
            v.object({
                id: v.string(),
                messages: v.array(vReadMessage),
                more: v.boolean(),
                /** Whether replies were read too; `false` for a chat on a computer, one that ever took in someone else's words, or one never stamped. */
                replies: v.boolean(),
                title: v.string(),
                titleCut: v.boolean(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const scope = await agentScopeOf(ctx, args.userId, args.deviceId, args.agentThreadId);
        const chat = scope === null ? null : await readableChat(ctx, args.userId, scope, args.chatId);

        if (chat === null) {
            return null;
        }

        const { opening, thread } = chat;
        const replies = !isHostRunThread(thread) && holdsOnlyOwnersWords(thread);

        // Tool steps, dividers and (without replies) the replies are skipped, so more rows are read than messages are returned.
        const window = args.limit * 4;
        const { complete, rows } = await readActivePathBounded(ctx, thread._id as Id<"threads">, thread.activeLeafMessageId, window);
        const messages: { at: number; cut: boolean; role: "assistant" | "user"; text: string }[] = [];
        let used = 0;
        let more = !complete || rows.length > window;

        for (const row of rows) {
            const typed = ownerTypedText(row, thread, args.userId);
            const reply = typed === undefined && replies ? replyText(row, args.userId) : undefined;
            const words = typed ?? reply;

            if (words === undefined) {
                continue;
            }

            const shown = forMasking(words, MESSAGE_MAX_CHARS);

            if (messages.length >= args.limit || (messages.length > 0 && used + shown.text.length > READ_BUDGET_CHARS)) {
                more = true;
                break;
            }

            messages.push({ at: row._creationTime, cut: shown.cut, role: typed === undefined ? "assistant" : "user", text: shown.text });
            used += shown.text.length;
        }

        return {
            id: thread._id as string,
            messages: messages.toReversed(),
            more,
            replies,
            ...titleOf(opening),
        };
    });
