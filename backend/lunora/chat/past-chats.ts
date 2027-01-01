import { DEFAULT_THREAD_TITLE } from "@neore/ai/constants";
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalQuery } from "../_generated/server";
import { holdsOnlyOwnersWords } from "../agent/others-words";
import type { ThreadDoc, TypedPromptRow } from "../agent/validators";
import { MAX_LENGTH } from "../lib/validators";
import { isSearchIndexBuilding } from "../lib/search-index";
import { readMemoryEnabled } from "../memory/functions";
import { threadsLinkedToReference } from "../source-control/pr-threads";
import { listsSentPrompts, sentPromptOf } from "./functions";
import { isAppWrittenInThread } from "./lib/app-written-prompts";
import { createLineageJudge } from "./lib/past-chat-lineage";
import { pastChatsRefusal } from "./lib/private-chat";
import { PAST_CHAT_RESULTS_DEFAULT, PAST_CHAT_RESULTS_MAX, pastChatSnippet, pastChatTitle } from "./lib/past-chat-snippet";
import { capSearchTerms, matchesPhrases, matchesQueryTerms, phraseTermsOf, queryTerms } from "./lib/search-terms";
import { isTypedChatKind } from "./lib/typed-chat-kind";

/**
 * Index hits read before the filters, then once more with the wider window when too few survived: the current chat's
 * own prompt, branch copies and chats of another scope can take the first one. A hit past the wider window is not
 * searched. The same windows as the composer's prompt search.
 */
const PAST_CHAT_WINDOW = 100;
const PAST_CHAT_WINDOW_MAX = 400;
/** Thread lookups that run at once inside one search. */
const PAST_CHAT_LOOKUP_BATCH = 16;
/**
 * `threadRelationships` reads one search may make for its text matches, and at most as many again for its linked chats
 * (`past-chat-lineage.ts`: one per untagged chat on the way to a source, each read once); past it an untagged chat not judged
 * yet is no source.
 */
const PAST_CHAT_LINEAGE_READS = 64;

const vPastChatHit = v.object({
    /** The pull request or issue the query names, on a chat found by its link to it. */
    linked: v.optional(v.string()),
    sentAt: v.number(),
    /** Empty on a linked chat its person typed nothing into near the start. */
    snippet: v.string(),
    title: v.string(),
});

/** The tag of a chat started on a pull request (`recordWorkOnPullRequest`): the app writes its first message, the person the rest. */
const PULL_REQUEST_CHAT_TAG = "develop";

/** What tells whether a chat is one the person types into. */
type JudgedThread = Pick<ThreadDoc, "createdBy" | "externalThreadId" | "messengerConnectionId" | "tags">;

const sentAtOf = (message: TypedPromptRow): number => message.createdAt ?? message._creationTime;
/** A branch copies its rows with the same words and send time. */
const copyKeyOf = (message: TypedPromptRow, words: string): string => `${String(sentAtOf(message))}\u{0}${words}`;

/**
 * Links only the server writes when it copies a chat's rows into a new one: a branch (`branchThread`) and a side chat
 * (`side-chat.ts`). A link the owner can write (`createThreadRelationshipPublic`: a comparison) proves no copy, so it
 * makes no chat a source; a comparison chat is tagged and needs no link.
 */
const COPY_LINKS: ReadonlySet<string | undefined> = new Set(["branch", "side"]);
/** A chat's links read to find a copy link; a chat with more is judged on these. */
const PAST_CHAT_LINKS_READ = 8;

/**
 * Why a search did not run: memory is off for the user (the same kind of recall, so it follows that setting), the chat it
 * would answer in is not the caller's alone (a shared, group, public or messenger chat, where others would read the
 * result), or it is a sub-agent's or worker's chat, whose result is posted to the chat that started it.
 */
const vPastChatUnavailable = v.union(v.literal("background_run"), v.literal("memory_off"), v.literal("not_private"));

/**
 * The caller's own words from earlier chats that match `query`, best match first, at most {@link PAST_CHAT_RESULTS_MAX}:
 * each hit is the chat's title, when the words were sent (the tool dates it in the user's timezone) and an excerpt of what the
 * person typed (`typedText`), never a reply, a tool result, an attachment or a page. It reads the typed-words index
 * through `typedTextSearch`, which drops every locked chat (no proof is passed), and keeps only prompts the composer's
 * search would list (`listsSentPrompts`: the caller's own chat, not trashed, deleted, locked or temporary;
 * `sentPromptOf`: a typed user row, no goal round), with no not-typed mark (a prompt link, an extension's relay, an admin
 * acting as the owner), and never the chat it answers in. Only chats a person types into are read (`isTypedChatKind`,
 * and their branches and side chats): a messenger, sub-agent, worker, task, trigger, eval or pull request chat is not. A bot chat reads that bot's chats and the user's chats with no
 * bot, as memory reads the bot's notes and the user's own; a chat with no bot (or one whose bot is gone) reads only chats
 * with no bot. A hit holds every word of the query (the last one also as the start of a longer word), as the index matches. Branch copies (the same words
 * sent at the same time) list once. `truncated` says the last index window was full and fewer hits than asked for were
 * found, so an older match may not have been searched. `preparing` says the index is still being built after a deploy, so no words were searched yet.
 *
 * A query that is wholly one pull request or issue reference (`threadsLinkedToReference`) lists the chats linked to it first,
 * under the same rules and before the text matches: each once, with what its person typed first. A pull request's own chat, which
 * the text search leaves out for its app-written opening, counts here.
 */
export const searchPastChats = internalQuery
    .input({
        limit: v.optional(v.number()),
        /** The caller's clock, so the query stays deterministic: a grant past its `expiresAt` shares nothing. */
        now: v.number(),
        /** The organization the run started in: the space of a thread with none of its own (`policyOrganizationOf`). */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        query: v.string().max(MAX_LENGTH.long),
        threadId: v.id("threads"),
        userId: v.string().max(MAX_LENGTH.short),
    })
    .output(
        v.object({
            hits: v.array(vPastChatHit),
            /**
             * A listed title is of a chat that does not hold only the owner's words (`holdsOnlyOwnersWords`): a grantee may have renamed it, or
             * a model titled it from another person's words. The tool marks the run's chat, which may repeat it.
             */
            othersTitles: v.optional(v.literal(true)),
            preparing: v.optional(v.literal(true)),
            truncated: v.optional(v.literal(true)),
            unavailable: v.optional(vPastChatUnavailable),
        }),
    )
    .query(async ({ args: { limit, now, organizationId, query, threadId, userId }, ctx: context }) => {
        if (!(await readMemoryEnabled(context, userId, { organizationId, threadId }))) {
            context.log.event("chat.search_past_chats", { listed: 0, unavailable: "memory_off" });

            return { hits: [], unavailable: "memory_off" as const };
        }

        const current = await context.db.get("threads", threadId);
        const refused = await pastChatsRefusal(context, current, userId, now);

        // `!current` is already "not_private"; checked again for the type.
        if (refused !== undefined || !current) {
            const unavailable = refused ?? "not_private";

            context.log.event("chat.search_past_chats", { listed: 0, unavailable });

            return { hits: [], unavailable };
        }

        const text = capSearchTerms(query.trim().slice(0, MAX_LENGTH.short).trim());
        const terms = queryTerms(text);

        if (terms.length === 0) {
            context.log.event("chat.search_past_chats", { listed: 0, widened: false });

            return { hits: [] };
        }

        const phrases = phraseTermsOf(query);
        const wanted = Math.max(1, Math.min(PAST_CHAT_RESULTS_MAX, Math.floor(limit ?? PAST_CHAT_RESULTS_DEFAULT)));

        // A bot that is gone, or no longer the caller's, scopes nothing: the chat reads as one with no bot.
        const bot = current.botId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId: current.botId, userId }) : null;
        const scopeBot = bot ? current.botId : undefined;
        const inScope = (thread: Pick<ThreadDoc, "botId">): boolean => (thread.botId ?? null) === null || thread.botId === scopeBot;
        const threads = new Map<string, ThreadDoc | null>();

        // A chat judged by itself, with no link read: a tagged or messenger chat by its kind, an import as no source.
        const judgedByKind = (thread: JudgedThread): "no" | "yes" | undefined => {
            if ((thread.tags ?? []).length > 0 || thread.externalThreadId !== undefined || thread.messengerConnectionId !== undefined) {
                return isTypedChatKind(thread) ? "yes" : "no";
            }

            // An imported conversation (`chat-import/`) holds words typed elsewhere, whatever it is linked to.
            return thread.createdBy?.startsWith("import:") === true ? "no" : undefined;
        };
        // For a chat found by its link, a pull request's own chat is one the person types into.
        const judgedWhenLinked = (thread: JudgedThread): "no" | "yes" | undefined =>
            judgedByKind({ ...thread, tags: (thread.tags ?? []).filter((tag) => tag !== PULL_REQUEST_CHAT_TAG) });

        // It lists only what `listsSentPrompts` does (`isSearchEligible`), in every organization, as the text search below.
        const linkedThreads = await threadsLinkedToReference(
            context,
            userId,
            query,
            undefined,
            (thread) => thread._id !== threadId && inScope(thread) && judgedWhenLinked(thread) !== "no",
        );

        for (const { thread } of linkedThreads) {
            threads.set(thread._id, thread as ThreadDoc);
        }

        const threadOf = async (id: string): Promise<ThreadDoc | null> => {
            if (!threads.has(id)) {
                threads.set(id, await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: id as Id<"threads"> }));
            }

            return threads.get(id) ?? null;
        };

        // Whether a chat's prompts are the caller's typed words: a tagged chat by its kind; an untagged one (a branch or side
        // chat) as the chat it was copied from, and only while every chat on the way there is one the search may list
        // (`listsSentPrompts`): a branch made before its parent was locked, trashed or deleted holds that chat's prompts.
        // An import and a link of another kind are no source. `past-chat-lineage.ts` decides which chats to read and when.
        const lineageBy = (judged: typeof judgedByKind) =>
            createLineageJudge(
                {
                    judgedWithoutLinks: (id) => {
                        const thread = threads.get(id) ?? null;

                        return thread ? judged(thread) : "no";
                    },
                    readParents: async (id) => {
                        const links = await context.db
                            .query("threadRelationships")
                            .withIndex("by_thread", (q) => q.eq("threadId", id as Id<"threads">))
                            .take(PAST_CHAT_LINKS_READ);
                        const parents: string[] = [];

                        // Any copy link to a source makes the chat one: a comparison link beside a branch's does not hide it.
                        for (const link of links) {
                            if (
                                COPY_LINKS.has(link.branchType) &&
                                (link.userId ?? userId) === userId &&
                                listsSentPrompts(await threadOf(link.parentThreadId), userId)
                            ) {
                                parents.push(link.parentThreadId);
                            }
                        }

                        return parents;
                    },
                },
                PAST_CHAT_LINEAGE_READS,
            );
        const lineage = lineageBy(judgedByKind);

        const linkedOrder = await lineageBy(judgedWhenLinked).select(
            linkedThreads.map(({ thread }) => {
                return { key: thread._id, threadId: thread._id };
            }),
            new Set(),
            wanted,
        );
        const linkedIds = new Set<string>(linkedOrder.map((index) => linkedThreads[index]!.thread._id));
        // The chats whose titles are handed back, judged at the end (`othersTitles`) on their stored rows: the copies read here are
        // `publicThread`s, which carry no mark.
        const titled = new Set<Id<"threads">>(linkedOrder.map((index) => linkedThreads[index]!.thread._id as Id<"threads">));
        const othersTitled = async (): Promise<boolean> => {
            const rows = await Promise.all([...titled].map(async (id) => await context.db.get("threads", id)));

            return rows.some((row) => row === null || !holdsOnlyOwnersWords(row));
        };
        const linkedPrompts = new Set<string>();
        const linkedHits = await Promise.all(
            linkedOrder.map(async (index) => {
                const { thread, ...reference } = linkedThreads[index]!;
                const rows = await context.runQuery(internal.agent.messages.openingTypedPrompts, { threadId: thread._id, userId });
                const opening = rows.find((row) => {
                    const prompt = sentPromptOf(row);

                    return (
                        prompt !== undefined &&
                        prompt.draftFrom === undefined &&
                        !isAppWrittenInThread({ order: row.order, text: prompt.typed }, [...(thread.tags ?? []), PULL_REQUEST_CHAT_TAG])
                    );
                });
                const words = opening?.typedText ?? "";

                if (opening) {
                    linkedPrompts.add(copyKeyOf(opening, words));
                }

                return {
                    linked: "issue" in reference ? `issue ${reference.issue}` : `pull request ${reference.repository}#${String(reference.number)}`,
                    sentAt: opening ? sentAtOf(opening) : thread._creationTime,
                    snippet: pastChatSnippet(words, terms),
                    title: pastChatTitle(thread.title ?? DEFAULT_THREAD_TITLE),
                };
            }),
        );

        const collect = async (window: number) => {
            const { filled, messages } = await context.runQuery(internal.agent.messages.typedTextSearch, { limit: window, text, userId });
            const typed = messages.flatMap((message) => {
                const prompt = sentPromptOf(message);

                // A prompt with a not-typed mark holds words the person did not write. Every query word must match, as the index does.
                return prompt !== undefined && prompt.draftFrom === undefined && matchesQueryTerms(prompt.typed, terms) && matchesPhrases(prompt.typed, phrases)
                    ? [{ message, typed: prompt.typed }]
                    : [];
            });
            // One hit per copy of a branch's row, and none for a copy of a prompt of the chat this answers in (its parent's or a
            // sibling branch's row) or of one a linked chat already shows.
            const seen = new Set([
                ...linkedPrompts,
                ...typed.filter(({ message }) => message.threadId === threadId).map(({ message, typed: words }) => copyKeyOf(message, words)),
            ]);
            // A linked chat is listed already, once.
            const elsewhere = typed.filter(({ message }) => message.threadId !== threadId && !linkedIds.has(message.threadId));
            const unseen = [...new Set(elsewhere.map(({ message }) => message.threadId))].filter((id) => !threads.has(id));

            for (let start = 0; start < unseen.length; start += PAST_CHAT_LOOKUP_BATCH) {
                const batch = unseen.slice(start, start + PAST_CHAT_LOOKUP_BATCH);
                const found = await Promise.all(
                    batch.map((id) => context.runQuery(internal.agent.threads.getThreadInternal, { threadId: id as Id<"threads"> })),
                );

                for (const [offset, id] of batch.entries()) {
                    threads.set(id, found[offset] ?? null);
                }
            }

            const listable = (thread: ThreadDoc | null): thread is ThreadDoc => listsSentPrompts(thread, userId) && inScope(thread);
            // A row of a chat the search may not list (trashed, another bot's) is no candidate: it lists nothing and takes no
            // words from a later copy.
            const candidates = elsewhere.flatMap(({ message, typed: words }) => {
                const thread = threads.get(message.threadId) ?? null;

                return listable(thread) ? [{ key: copyKeyOf(message, words), message, thread, words }] : [];
            });
            const chosen = await lineage.select(
                candidates.map(({ key, thread }) => {
                    return { key, threadId: thread._id };
                }),
                seen,
                wanted - linkedHits.length,
            );
            const matches = chosen.map((index) => {
                const { message, thread, words } = candidates[index]!;

                titled.add(thread._id as Id<"threads">);

                return { sentAt: sentAtOf(message), snippet: pastChatSnippet(words, terms), title: pastChatTitle(thread.title ?? DEFAULT_THREAD_TITLE) };
            });

            return { filled, hits: [...linkedHits, ...matches] };
        };

        try {
            let { filled, hits } = await collect(PAST_CHAT_WINDOW);
            const widened = filled && hits.length < wanted;

            if (widened) {
                ({ filled, hits } = await collect(PAST_CHAT_WINDOW_MAX));
            }

            // A full window with every asked-for hit found is a complete answer; only one that came up short may be missing some.
            const truncated = filled && hits.length < wanted;

            context.log.event("chat.search_past_chats", { linked: linkedHits.length, listed: hits.length, truncated, widened });

            return { hits, ...((await othersTitled()) && { othersTitles: true as const }), ...(truncated && { truncated: true as const }) };
        } catch (error) {
            // After a deploy that adds `typed_text_search`, Lunora refuses the index until its backfill covers the existing
            // messages: "not ready yet", not a failure and not "no match".
            if (isSearchIndexBuilding(error)) {
                context.log.event("chat.search_past_chats", { linked: linkedHits.length, listed: linkedHits.length, preparing: true, widened: false });

                return { hits: linkedHits, ...((await othersTitled()) && { othersTitles: true as const }), preparing: true as const };
            }

            throw error;
        }
    });
