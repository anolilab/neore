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
import { type LimitsOutput, withoutNumbers } from "./limits-output";
import { ownNumbersRefusal, pastChatsRefusal, requestedChatRefusal } from "./private-chat";

type PrivateTool = (typeof BUILTIN_TOOLS_PRIVATE_CHAT_ONLY)[number];
/** The predicate a tool's own check uses: `searchPastChats`'s (`search_memory`'s too), the one a requested memory change runs under, or `checkLimits`'s. */
type ChatCheck = "ownNumbers" | "pastChats" | "requested";
type Refusal = "background_run" | WithheldReason;

/** The counts of a forget result, which hold no memory text. */
const FORGET_COUNTS = ["changed", "gone", "merged", "unchecked"] as const;

type Rule = {
    chat: ChatCheck;
    /** Whether a result's output holds the user's private text; one that holds none (a refusal of the tool's own) is kept. */
    holdsPrivateText: (output: Record<string, unknown>) => boolean;
    /** The call's input as a chat it no longer belongs to may store it: what it names, never memory text. */
    input: (input: unknown) => unknown;
    refusal: (output: unknown, why: Refusal) => unknown;
};

/** What a stored row id looks like (a UUID): a title, however it is spelled, never matches, so the owner's wording is never kept as an id. */
const PROCEDURE_ID_SHAPE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

const listed = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

const RULES: Record<PrivateTool, Rule> = {
    // The input names chats by id and may name a new collection, the owner's own wording: it is stored empty. The result holds ids,
    // counts and reasons; the reason of a refused collection can repeat no name.
    arrangeChats: {
        chat: "requested",
        holdsPrivateText: () => false,
        input: () => {
            return { moves: [] };
        },
        refusal: () => {
            return { createdCollectionIds: [], moved: 0, problem: "The chat is no longer the person's alone.", refused: [], status: "refused" };
        },
    },
    // What is left of the person's limits and credits. Whether a limit still has room stays, as a refused call would tell it anyway.
    checkLimits: {
        chat: "ownNumbers",
        holdsPrivateText: (output) => output.numbersWithheld !== true,
        input: () => {
            return {};
        },
        refusal: (output) => withoutNumbers(output as LimitsOutput | undefined),
    },
    // The call's input is the text of the owner's agent: it is stored empty. A refusal's reason can repeat part of it (the slug), so
    // it is replaced; a created result holds an id, never text, and stays.
    createAgent: {
        chat: "requested",
        holdsPrivateText: (output) => output.reason !== undefined,
        input: () => {
            return { description: "", instructions: "", name: "", slug: "" };
        },
        refusal: () => {
            return { reason: "The chat is no longer the person's alone.", status: "refused" };
        },
    },
    // What a confirmed call deleted stays told as a count, as the tool tells a refusal that came after the delete. A
    // confirm's input names each memory by id and the text the user was shown: only the ids stay.
    forget: {
        chat: "requested",
        holdsPrivateText: (output) => listed(output.deleted) || listed(output.candidates),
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
    // The titles of the owner's other chats and the names of their collections; the text a call looked for can repeat one.
    listChats: {
        chat: "requested",
        holdsPrivateText: (output) => listed(output.chats) || listed(output.collections),
        input: () => {
            return {};
        },
        refusal: () => {
            return { chats: [], collections: [], truncated: false, unavailable: "not_private" };
        },
    },
    // The steps are the only private text. A call keeps its argument only when it is an id (what the run's list shows), never
    // a title, which is the owner's own wording; a refusal is the tool's own `not_private` answer.
    procedure_read: {
        chat: "pastChats",
        holdsPrivateText: (output) => output.found === true,
        input: (input) => {
            const { procedure } = (input ?? {}) as { procedure?: unknown };

            return { procedure: typeof procedure === "string" && PROCEDURE_ID_SHAPE.test(procedure.trim()) ? procedure.trim() : "" };
        },
        refusal: () => {
            return { found: false, note: "Procedures are not read in a chat other people can read.", refused: "not_private" };
        },
    },
    // What was written stays told as a count, beside why an asked fact was refused and what stopped the request (reasons,
    // no text); the facts' text is withheld. The tool takes no input.
    remember: {
        chat: "requested",
        holdsPrivateText: (output) => listed(output.facts),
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
    // The call's input is the owner's own prompt: it is stored cut to its kind. The result holds ids and a time, never text, so it stays.
    scheduleFollowUp: {
        chat: "requested",
        holdsPrivateText: () => false,
        input: (input) => {
            const { kind } = (input ?? {}) as { kind?: unknown };

            return { instructions: "", kind: kind === "reminder" || kind === "task" ? kind : "reminder", title: "" };
        },
        refusal: () => {
            return { reason: "The chat is no longer the person's alone.", status: "refused" };
        },
    },
    // Under the check the tool's own refusal uses (`getMemoryChatRefusal`), so a locked chat keeps its result. A query
    // can name what a memory says: it is stored empty.
    searchMemory: {
        chat: "pastChats",
        holdsPrivateText: (output) => listed(output.memories),
        input: () => {
            return { query: "" };
        },
        refusal: (_output, why) => {
            return { memories: [], unavailable: why };
        },
    },
    // A query can repeat words of an earlier result: it is stored empty.
    searchPastChats: {
        chat: "pastChats",
        holdsPrivateText: (output) => listed(output.hits),
        input: () => {
            return { query: "" };
        },
        refusal: (_output, why) => {
            return { hits: [], unavailable: why };
        },
    },
    // The call's input is the text of the owner's project, the passage an edit replaces included: it is stored empty. A refusal's
    // reason can repeat a title of it, so it is replaced; an updated result holds no text and stays.
    updateProject: {
        chat: "requested",
        holdsPrivateText: (output) => output.reason !== undefined,
        input: () => {
            return { name: "" };
        },
        refusal: () => {
            return { reason: "The chat is no longer the person's alone.", status: "refused" };
        },
    },
};

/** What the owner alone reads back: text of theirs that later runs follow (an agent's instructions, a project's), the titles of their other chats and what is left of their limits. */
const OWNER_ONLY_TOOLS: ReadonlySet<string | undefined> = new Set(["arrangeChats", "checkLimits", "createAgent", "listChats", "updateProject"]);
/** The tools that hold no memory text: memory being off leaves their calls as they are. */
const MEMORY_FREE_TOOLS: ReadonlySet<string | undefined> = new Set([...OWNER_ONLY_TOOLS, "scheduleFollowUp"]);

type SavedPart = { input?: unknown; output?: { type?: string; value?: unknown }; toolCallId?: string; toolName?: string; type?: string };

/** The rule of a listed tool's call or result part. */
const ruleOf = (part: unknown): Rule | undefined => {
    const saved = (part ?? {}) as SavedPart;
    const tool = BUILTIN_TOOLS_PRIVATE_CHAT_ONLY.find((name) => name === saved.toolName);

    return (saved.type === "tool-call" || saved.type === "tool-result") && tool !== undefined ? RULES[tool] : undefined;
};

/**
 * Whether a result's output may stay as the tool returned it in a chat it is no longer private to: a JSON value that holds
 * no private text, such as the tool's own refusal (`memory_off`), which keeps its reason. Any other output (an error's text)
 * is replaced.
 */
const outputIsSafe = (saved: SavedPart, rule: Rule): boolean => {
    const value = saved.output?.type === "json" ? saved.output.value : undefined;

    return typeof value === "object" && value !== null && !rule.holdsPrivateText(value as Record<string, unknown>);
};

/** A result's output as a chat it is no longer private to may hold it: as the tool returned it when it holds no private text, else the tool's refusal. */
const withheldOutput = (saved: SavedPart, rule: Rule, why: Refusal): SavedPart["output"] =>
    outputIsSafe(saved, rule) ? saved.output : { type: "json", value: rule.refusal(saved.output?.type === "json" ? saved.output.value : undefined, why) };

/** A call or result as a chat it is no longer private to may store it: its input cut, an unsafe output its tool's refusal. */
const withheldPart = (saved: SavedPart, rule: Rule, why: Refusal): SavedPart => {
    const input = rule.input(saved.input);

    if (saved.type === "tool-call") {
        return { ...saved, input };
    }

    return { ...saved, input, output: withheldOutput(saved, rule, why) };
};

/**
 * A stored call or result of a private-chat-only tool as an ORGANIZATION reader of a shared chat may be sent it: the same cut a save
 * makes once the chat is shared (`withheldPart`, reason `shared`), so the input holds no memory text and the output is the tool's own
 * refusal. The call stays, so the chat still renders. Any other part comes back as it was.
 */
export const withholdPrivateToolPartFromReader = <P>(part: P): P => {
    const rule = ruleOf(part);

    return rule ? (withheldPart(part as SavedPart, rule, "shared") as P) : part;
};

const modelContentOf = (message: unknown): unknown[] => {
    const { content } = (message ?? {}) as { content?: unknown };

    return Array.isArray(content) ? content : [];
};

/** Whether a stored part is a call or result only the owner may read ({@link OWNER_ONLY_TOOLS}). */
export const isOwnerOnlyPart = (part: unknown): boolean => ruleOf(part) !== undefined && OWNER_ONLY_TOOLS.has((part as SavedPart).toolName);

/** Whether a stored row carries a call or result only the owner may read ({@link isOwnerOnlyPart}). */
export const carriesOwnerOnlyPart = (row: { message?: unknown }): boolean => modelContentOf(row.message).some((part) => isOwnerOnlyPart(part));

/**
 * Stored rows as `readerId` may read them: what `isOwnerOnlyPart` names is the owner's alone, so anyone else (a grantee of a chat shared
 * after the call was saved) gets the call cut as a save in a shared chat would cut it. `readerId` is `null` for a reader with no
 * person or an impersonating session. Reads a thread once per call, only when a row carries such a call; a `null` reader is never
 * the owner, so it reads none.
 */
export const withholdOwnerOnlyParts = async <ROW extends { message?: unknown; threadId?: string }>(
    ctx: Pick<QueryCtx, "db">,
    readerId: string | null,
    rows: ROW[],
): Promise<ROW[]> => {
    // All rows of a page share one thread: read it once and let the parallel row callbacks share the promise.
    const threads = new Map<string | undefined, Promise<Doc<"threads"> | null>>();
    const threadOf = (threadId: string | undefined): Promise<Doc<"threads"> | null> => {
        let thread = threads.get(threadId);

        if (!thread) {
            thread = ctx.db.get("threads", threadId as Id<"threads">);
            threads.set(threadId, thread);
        }

        return thread;
    };

    return await Promise.all(
        rows.map(async (row) => {
            const content = modelContentOf(row.message);

            if (content.every((part) => !isOwnerOnlyPart(part))) {
                return row;
            }

            if (readerId !== null) {
                const thread = await threadOf(row.threadId);

                if (thread?.userId === readerId) {
                    return row;
                }
            }

            const cut = content.map((part) => (isOwnerOnlyPart(part) ? withholdPrivateToolPartFromReader(part) : part));

            return { ...row, message: { ...(row.message as object), content: cut } };
        }),
    );
};

/** Whether any of the model's `messages` carries a call or result of a private-chat-only tool. */
export const carriesPrivateTool = (messages: ReadonlyArray<unknown>): boolean =>
    messages.some((message) => modelContentOf(message).some((part) => ruleOf(part) !== undefined));

/**
 * The model's `messages` for a replay that may not carry what a private chat holds. `chat`: the chat is still the person's alone;
 * `memory`: and memory is on. A chat that is not theirs alone cuts a follow-up call's input (the person's own prompt, as a save
 * cuts it); memory off, or that, cuts a memory tool's result as a save cuts it in such a chat (`withheldOutput`), so a count of
 * what was written or deleted and the tool's own refusal stay and only what holds memory text is replaced, and its call keeps only
 * the input form such a chat may store (`RULES`). A follow-up with memory off in a chat that is still theirs alone stays as it
 * was. Every part stays, so no call is left without a result.
 */
export const withholdPrivateReplay = (messages: ReadonlyArray<unknown>, readable: { chat: boolean; memory: boolean }): unknown[] =>
    messages.map((message) =>
        modelContentOf(message).some((part) => ruleOf(part) !== undefined)
            ? {
                  ...(message as object),
                  content: modelContentOf(message).map((part) => {
                      const saved = part as SavedPart;
                      const rule = ruleOf(part);
                      const allowed = readable.chat && (readable.memory || MEMORY_FREE_TOOLS.has(saved.toolName));

                      if (!rule || allowed) {
                          return part;
                      }

                      // A stored result repeats its call's input: it is cut alike, when it carries one.
                      return saved.type === "tool-call"
                          ? { ...saved, input: rule.input(saved.input) }
                          : { ...saved, ...("input" in saved && { input: rule.input(saved.input) }), output: withheldOutput(saved, rule, "not_private") };
                  }),
              }
            : message,
    );

const contentOf = (entry: { message: { content?: unknown } }): unknown[] => (Array.isArray(entry.message.content) ? entry.message.content : []);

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

    if (chat === "ownNumbers") {
        return await ownNumbersRefusal(ctx, thread, userId ?? "", now);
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

                    const saved = part as SavedPart;
                    const next = withheldPart(saved, rule, why);

                    // The event marks a result the save replaced: the race between the tool's own check and the save.
                    if (next.output !== saved.output) {
                        ctx.log.event("chat.private_tool_result_withheld", { reason: why, threadId, tool: next.toolName ?? "" });
                    }

                    return next;
                }),
            );

            return { ...entry, message: { ...entry.message, content } };
        }),
    );
};
