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
import { BUILTIN_TOOLS_PRIVATE_CHAT_ONLY, type WithheldReason } from "./person-tools";
import { pastChatsRefusal, requestedChatRefusal } from "./private-chat";

type PrivateTool = (typeof BUILTIN_TOOLS_PRIVATE_CHAT_ONLY)[number];
/** The predicate a tool's own check uses: `searchPastChats`'s, or the one a requested memory change runs under. */
type ChatCheck = "pastChats" | "requested";
type Refusal = "background_run" | WithheldReason;

/** The counts of a forget result, which hold no memory text. */
const FORGET_COUNTS = ["changed", "gone", "merged", "unchecked"] as const;

type Rule = {
    chat: ChatCheck;
    /** The call's input as a chat it no longer belongs to may store it: what it names, never memory text. */
    input: (input: unknown) => unknown;
    refusal: (output: unknown, why: Refusal) => unknown;
};

const RULES: Record<PrivateTool, Rule> = {
    // What a confirmed call deleted stays told as a count, as the tool tells a refusal that came after the delete. A
    // confirm's input names each memory by id and the text the user was shown: only the ids stay.
    forget: {
        chat: "requested",
        input: (input) => {
            const { memories } = (input ?? {}) as { memories?: unknown };

            return Array.isArray(memories)
                ? {
                      memories: memories.map((memory) => {
                          return { id: (memory as { id?: unknown } | null)?.id };
                      }),
                  }
                : {};
        },
        refusal: (output, why): ForgetResult => {
            const result = (output ?? {}) as Partial<ForgetResult>;
            const deletedCount = (result.deletedCount ?? 0) + (Array.isArray(result.deleted) ? result.deleted.length : 0);
            const counts = FORGET_COUNTS.filter((key) => typeof result[key] === "number").map((key) => [key, result[key]]);

            return {
                deleted: [],
                status: "not_private",
                ...(deletedCount > 0 && { deletedCount, withheldBecause: why as WithheldReason }),
                ...Object.fromEntries(counts),
            };
        },
    },
    // What was written stays told as a count, beside why an asked fact was refused and what stopped the request (reasons,
    // no text); the facts' text is withheld. The tool takes no input.
    remember: {
        chat: "requested",
        input: () => {
            return {};
        },
        refusal: (output, why): RememberResult => {
            const { facts, refused, stopped } = (output ?? {}) as Partial<RememberResult>;
            const savedCount = Array.isArray(facts) ? facts.length : 0;

            return {
                facts: [],
                status: "not_private",
                ...(savedCount > 0 && { savedCount, withheldBecause: why as WithheldReason }),
                ...(Array.isArray(refused) && refused.length > 0 && { refused }),
                ...(stopped !== undefined && { stopped }),
            };
        },
    },
    // A query can repeat words of an earlier result: it is stored empty.
    searchPastChats: {
        chat: "pastChats",
        input: () => {
            return { query: "" };
        },
        refusal: (_output, why) => {
            return { hits: [], unavailable: why };
        },
    },
};

type SavedPart = { input?: unknown; output?: { type?: string; value?: unknown }; toolCallId?: string; toolName?: string; type?: string };

/** The rule of a listed tool's call or result part. */
const ruleOf = (part: unknown): Rule | undefined => {
    const saved = (part ?? {}) as SavedPart;
    const listed = BUILTIN_TOOLS_PRIVATE_CHAT_ONLY.find((name) => name === saved.toolName);

    return (saved.type === "tool-call" || saved.type === "tool-result") && listed !== undefined ? RULES[listed] : undefined;
};

/** A call or result as a chat it is no longer private to may store it: its input cut, a result's output its tool's refusal. */
const withheldPart = (saved: SavedPart, rule: Rule, why: Refusal): SavedPart => {
    const input = rule.input(saved.input);

    if (saved.type === "tool-call") {
        return { ...saved, input };
    }

    return { ...saved, input, output: { type: "json", value: rule.refusal(saved.output?.type === "json" ? saved.output.value : undefined, why) } };
};

const contentOf = (entry: { message: { content?: unknown } }): unknown[] => (Array.isArray(entry.message.content) ? entry.message.content : []);

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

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

    return thread && userId ? await requestedChatRefusal(ctx, thread, userId, now) : "not_private";
};

/**
 * `messages` as they may be saved now: in a chat that is no longer the user's alone, a private-chat-only tool's result is
 * replaced by that tool's refusal, and the input of its calls and results (a call waiting for approval included) by a form
 * with no private text. `userId` is the run's user; the thread's owner when the save names none. Reads nothing unless a row
 * carries such a part.
 */
export const withholdPrivateToolResults = async <M extends { message: { content?: unknown; role?: string } }>(
    ctx: Pick<QueryCtx, "db" | "log" | "now">,
    threadId: Id<"threads">,
    userId: string | undefined,
    messages: M[],
): Promise<M[]> => {
    const carries = (entry: M): boolean => contentOf(entry).some((part) => ruleOf(part) !== undefined);

    if (messages.every((entry) => !carries(entry))) {
        return messages;
    }

    const thread = await ctx.db.get("threads", threadId);
    const owner = userId ?? thread?.userId ?? undefined;

    // No user to be private to: every listed part is withheld, and the save is logged as such.
    if (owner === undefined) {
        ctx.log.event("chat.private_tool_result_no_owner", { threadId });
    }

    const { now } = ctx;
    const checks = new Map<ChatCheck, Promise<Refusal | undefined>>();
    const refusalOf = async (chat: ChatCheck): Promise<Refusal | undefined> => {
        let check = checks.get(chat);

        if (!check) {
            check = chatRefusal(ctx, chat, thread, owner, now);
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
                contentOf(entry).map(async (part) => {
                    const rule = ruleOf(part);
                    const why = rule && (await refusalOf(rule.chat));

                    if (!rule || why === undefined) {
                        return part;
                    }

                    const next = withheldPart(part as SavedPart, rule, why);

                    // A part already in its withheld form (a result the tool's own check refused, with no input) is left as it is.
                    if (sameJson(next, part)) {
                        return part;
                    }

                    ctx.log.event("chat.private_tool_result_withheld", { part: next.type ?? "", reason: why, threadId, tool: next.toolName ?? "" });

                    return next;
                }),
            );

            return { ...entry, message: { ...entry.message, content } };
        }),
    );
};
