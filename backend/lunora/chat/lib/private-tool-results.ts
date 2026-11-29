/**
 * The save-time check for tools that answer only in a chat that is the user's alone (`BUILTIN_TOOLS_PRIVATE_CHAT_ONLY`).
 * Each checks the chat when it runs; a chat shared or locked between that check and the save would still store what it
 * found, for the model and the transcript. So the write that stores a step's tool results checks the chat again, with the
 * tool's own predicate and the grants read on the primary, and stores the tool's own refusal in place of a result the chat
 * may no longer hold. Results already stored stay; this decides only what a save writes.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { ForgetResult } from "../../memory/forget";
import type { RememberResult } from "../../memory/remember";
import { BUILTIN_TOOLS_PRIVATE_CHAT_ONLY } from "./person-tools";
import { isRequestedChatPrivate, pastChatsRefusal } from "./private-chat";

type PrivateTool = (typeof BUILTIN_TOOLS_PRIVATE_CHAT_ONLY)[number];
/** The predicate a tool's own check uses: `searchPastChats`'s, or the one a requested memory change runs under. */
type ChatCheck = "pastChats" | "requested";
type Refusal = "background_run" | "not_private";

/** The counts of a forget result, which hold no memory text. */
const FORGET_COUNTS = ["changed", "gone", "merged", "unchecked"] as const;

const RULES: Record<PrivateTool, { chat: ChatCheck; refusal: (output: unknown, why: Refusal) => unknown }> = {
    // What a confirmed call deleted stays told as a count, as the tool tells a refusal that came after the delete.
    forget: {
        chat: "requested",
        refusal: (output): ForgetResult => {
            const result = (output ?? {}) as Partial<ForgetResult>;
            const deletedCount = (result.deletedCount ?? 0) + (Array.isArray(result.deleted) ? result.deleted.length : 0);
            const counts = FORGET_COUNTS.filter((key) => typeof result[key] === "number").map((key) => [key, result[key]]);

            return { deleted: [], status: "not_private", ...(deletedCount > 0 && { deletedCount }), ...Object.fromEntries(counts) };
        },
    },
    // What was written stays told as a count; the facts' text is withheld.
    remember: {
        chat: "requested",
        refusal: (output): RememberResult => {
            const { facts } = (output ?? {}) as Partial<RememberResult>;
            const savedCount = Array.isArray(facts) ? facts.length : 0;

            return { facts: [], status: "not_private", ...(savedCount > 0 && { savedCount }) };
        },
    },
    searchPastChats: {
        chat: "pastChats",
        refusal: (_output, why) => {
            return { hits: [], unavailable: why };
        },
    },
};

type SavedPart = { output?: { type?: string; value?: unknown }; toolName?: string; type?: string };

const ruleOf = (part: unknown) => {
    const { toolName, type } = (part ?? {}) as SavedPart;
    const listed = BUILTIN_TOOLS_PRIVATE_CHAT_ONLY.find((name) => name === toolName);

    return type === "tool-result" && listed !== undefined ? RULES[listed] : undefined;
};

/** Why `chat`'s check refuses the chat now, or `undefined` while it still holds. */
const chatRefusal = async (
    ctx: Pick<QueryCtx, "db">,
    chat: ChatCheck,
    thread: Doc<"threads"> | null,
    userId: string | undefined,
    now: number,
): Promise<Refusal | undefined> => {
    if (chat === "pastChats") {
        return await pastChatsRefusal(ctx, thread, userId ?? "", now);
    }

    return thread && userId && (await isRequestedChatPrivate(ctx, thread, userId, now)) ? undefined : "not_private";
};

/**
 * `messages` as they may be saved now: a result of a private-chat-only tool in a chat that is no longer `userId`'s alone is
 * replaced by that tool's refusal, with no private text. Reads nothing unless a row carries such a result.
 */
export const withholdPrivateToolResults = async <M extends { message: { content?: unknown; role?: string } }>(
    ctx: Pick<QueryCtx, "db" | "log">,
    threadId: Id<"threads">,
    userId: string | undefined,
    messages: M[],
): Promise<M[]> => {
    const carries = (entry: M): boolean =>
        entry.message.role === "tool" && Array.isArray(entry.message.content) && entry.message.content.some((part) => ruleOf(part) !== undefined);

    if (messages.every((entry) => !carries(entry))) {
        return messages;
    }

    const thread = await ctx.db.get("threads", threadId);
    const now = Date.now();
    const checks = new Map<ChatCheck, Promise<Refusal | undefined>>();
    const refusalOf = async (chat: ChatCheck): Promise<Refusal | undefined> => {
        let check = checks.get(chat);

        if (!check) {
            check = chatRefusal(ctx, chat, thread, userId, now);
            checks.set(chat, check);
        }

        return await check;
    };

    return await Promise.all(
        messages.map(async (entry) => {
            if (!carries(entry)) {
                return entry;
            }

            const content = await Promise.all(
                (entry.message.content as unknown[]).map(async (part) => {
                    const rule = ruleOf(part);
                    const why = rule && (await refusalOf(rule.chat));

                    if (!rule || why === undefined) {
                        return part;
                    }

                    const saved = part as SavedPart;
                    const stored = saved.output?.type === "json" ? saved.output.value : undefined;
                    const refusal = rule.refusal(stored, why);

                    // A result that already is the refusal (the tool's own check refused) is left as it is.
                    if (JSON.stringify(refusal) === JSON.stringify(stored)) {
                        return part;
                    }

                    ctx.log.event("chat.private_tool_result_withheld", { reason: why, threadId, tool: saved.toolName });

                    return { ...saved, output: { type: "json", value: refusal } };
                }),
            );

            return { ...entry, message: { ...entry.message, content } };
        }),
    );
};
