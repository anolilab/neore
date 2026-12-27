/**
 * What Neore's own tools let a coding agent on the person's computer read of their chats (`acp/own-tools.ts`). Every read is for the
 * VERIFIED device's owner, from the chat the agent's session belongs to, and a chat is readable only when all of these hold:
 *
 * - it is the owner's and nobody else's text can be in it (`isDeviceEligibleThread`: not shared with a person or an organization,
 *   not public, not a group chat, not a messenger conversation), and it is not a sub-agent's or worker's chat, whose brief the lead's
 *   model wrote, maybe from a teammate's words. Another person's words can still sit in the owner's rows: a chat shared once holds the
 *   turns others began, and a prompt marked as guest text (a copy of someone's shared chat, a guest's note, a teammate's steer) is
 *   saved under the owner. A read returns only the owner's own prompts and the replies to them, and a chat that starts with someone
 *   else's words (a copy, whose title is theirs too) is not readable at all;
 * - it is not locked, temporary, or being deleted;
 * - it is in the same space as the agent's chat (the same organization, or both personal);
 * - the computer's project scope admits it, as it would a device tool in that chat.
 *
 * A chat that fails any of them reads exactly as one that does not exist. The agent's own chat must be the owner's alone and not a
 * sub-agent's or worker's: such a chat reports to a lead chat, which may be shared after the worker started.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { readActivePathBounded } from "../agent/active-path";
import { MAX_SENSITIVE_TERM_LENGTH } from "../chat/lib/sensitive-terms";
import { isChildRunThread } from "../chat/lib/typed-chat-kind";
import { loadEligibleThread } from "../devices/internal";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { isGuestTextPart } from "../lib/guest-text";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";

/** Chats one list call may name. */
export const MAX_LISTED_CHATS = 50;

/** Messages one read may return, newest first from the end of the chat. */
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

/** Whether a saved row is a prompt with words the owner did not write: a guest's note, a copied chat's prompt, a teammate's steer. */
const holdsGuestText = (row: Pick<Doc<"messages">, "message">): boolean => {
    const content = (row.message as { content?: unknown } | undefined)?.content;

    return Array.isArray(content) && content.some((part: { providerOptions?: unknown }) => isGuestTextPart(part));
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

/** The chat when the rules at the top of this file let the agent read it, else `null`. */
const readableChat = async (ctx: Reader, userId: string, scope: AgentScope, chatId: string): Promise<Doc<"threads"> | null> => {
    const threadId = ctx.db.normalizeId("threads", chatId);
    const thread = threadId === null ? null : await loadEligibleThread(ctx, threadId, userId);

    if (thread === null || isThreadLocked(thread) || isChildRunThread(thread) || thread.isTemporary === true || thread.deletingAt !== undefined) {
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

    // A chat that opens with someone else's words (a copy of their shared chat, a guest's note) has their title as well.
    const first = await ctx.db.messages.findFirst({ orderBy: [{ order: "asc" }, { stepOrder: "asc" }], where: { threadId: thread._id } });

    return first !== null && holdsGuestText(first) ? null : thread;
};

const titleOf = (thread: Doc<"threads">): ForMasking => forMasking(thread.title?.trim() || "Untitled", CHAT_TITLE_MAX_CHARS);

const vScopeArgs = {
    agentThreadId: v.string().max(MAX_LENGTH.id),
    deviceId: v.string().max(MAX_LENGTH.id),
    userId: v.string().max(MAX_LENGTH.id),
};

const vListedChat = v.object({
    id: v.string(),
    runsOnComputer: v.boolean(),
    title: v.string(),
    titleCut: v.boolean(),
    updatedAt: v.union(v.number(), v.null()),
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
            chats: chats.flatMap((thread) =>
                thread === null
                    ? []
                    : [
                          {
                              id: thread._id as string,
                              runsOnComputer: thread.runner === "host",
                              title: titleOf(thread).text,
                              titleCut: titleOf(thread).cut,
                              updatedAt: thread.updatedAt ?? null,
                          },
                      ],
            ),
            nextCursor: page.isDone ? null : (page.continueCursor ?? null),
        };
    });

const vReadMessage = v.object({ at: v.number(), cut: v.boolean(), role: v.union(v.literal("assistant"), v.literal("user")), text: v.string() });

/** The last messages of one readable chat, oldest first, on the path its owner is looking at. `null` when it is not readable. */
export const readChatForAgent = internalQuery
    .input({ ...vScopeArgs, chatId: v.string().max(MAX_LENGTH.id), limit: v.number().int().min(1).max(MAX_READ_MESSAGES) })
    .output(
        v.union(
            v.null(),
            v.object({
                id: v.string(),
                messages: v.array(vReadMessage),
                more: v.boolean(),
                runsOnComputer: v.boolean(),
                title: v.string(),
                titleCut: v.boolean(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const scope = await agentScopeOf(ctx, args.userId, args.deviceId, args.agentThreadId);
        const thread = scope === null ? null : await readableChat(ctx, args.userId, scope, args.chatId);

        if (thread === null) {
            return null;
        }

        // Rows without words of their own (tool steps, dividers) are skipped, so a few more are read than are returned.
        const { complete, rows } = await readActivePathBounded(ctx, thread._id as Id<"threads">, thread.activeLeafMessageId, args.limit * 3);
        const othersRow = (row: (typeof rows)[number]): boolean =>
            (row.userId !== undefined && row.userId !== args.userId) || (row.maskOwner !== undefined && row.maskOwner !== args.userId);
        // Whose turn each row is in, from the prompt before it: a reply to a teammate's prompt in a chat shared once is saved under the
        // owner (a continuation after an approval is), and carries their words, and so does a reply to a prompt marked as guest text. A
        // reply whose prompt lies before the rows read is left out.
        let promptIsOwners: boolean | undefined;
        const ownersTurn = rows
            .toReversed()
            .map((row) => {
                if ((row.message as { role?: string } | undefined)?.role === "user") {
                    promptIsOwners = !othersRow(row) && !holdsGuestText(row);
                }

                return promptIsOwners === true && !othersRow(row);
            })
            .toReversed();

        const messages: { at: number; cut: boolean; role: "assistant" | "user"; text: string }[] = [];
        let used = 0;
        let more = !complete || rows.length > args.limit * 3;

        for (const [index, row] of rows.entries()) {
            const role = (row.message as { role?: string } | undefined)?.role;
            const text = row.text?.trim();

            // Only saved rows of the owner's own turns: a reply still being written or one that failed is not what was said.
            if ((role !== "user" && role !== "assistant") || !text || row.status !== "success" || !ownersTurn[index]) {
                continue;
            }

            const shown = forMasking(text, MESSAGE_MAX_CHARS);

            if (messages.length >= args.limit || (messages.length > 0 && used + shown.text.length > READ_BUDGET_CHARS)) {
                more = true;
                break;
            }

            messages.push({ at: row._creationTime, cut: shown.cut, role, text: shown.text });
            used += shown.text.length;
        }

        return {
            id: thread._id as string,
            messages: messages.toReversed(),
            more,
            runsOnComputer: thread.runner === "host",
            title: titleOf(thread).text,
            titleCut: titleOf(thread).cut,
        };
    });
