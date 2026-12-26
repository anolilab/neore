/**
 * "What mail is in this person's inbox right now", read through their own Gmail connection for an event
 * watcher (`triggers/event-sources/connector.ts`). Runs in actions only: it decrypts a grant and calls the
 * provider's hosted MCP server.
 *
 * It fails CLOSED. A response that does not match {@link searchResponseSchema}, a tool that reports an error, a missing
 * result, a message that does not say which labels it has and a search too long to read in one check are all failed
 * checks, never "nothing new". Only a reply that is a valid, empty envelope (`{}`, which Google documents as "zero
 * matching items") means no mail; one that has no `threads` but reports omitted content or a result count is not empty.
 *
 * It calls two READ-ONLY tools, named by {@link GMAIL_INBOX_TOOL}. The client is asked for those two alone
 * (`tools({ schemas })` lists only the names given), so a write tool cannot be reached from here.
 */
import { createMCPClient } from "@ai-sdk/mcp";
import { z } from "zod";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { renewBearer, retryOnUnauthorized, withBearer } from "../chat/lib/mcp-auth-retry";
import type { MCPServerConfig, MCPServerOAuth } from "../chat/lib/mcp-tools";
import { assertSafeMcpUrl, headersToRecord } from "../chat/lib/mcp-tools";
import { mcpTransport } from "../chat/lib/mcp-transport";
import { FETCH_TIMEOUT_MS } from "../lib/fetch-timeout";
import { EventCheckError } from "../triggers/event-sources/check-failure";
import { EVENT_MAX_MAIL_THREAD_READS } from "../triggers/event-sources/types";
import type { ConnectorGrant } from "./lib/grant-runtime";
import { oauthHooksFor, obtainAccessToken } from "./lib/grant-runtime";
import { formatMailFilter, matchesMailFilter, parseMailFilter } from "./gmail-query";

/**
 * The read tools that answer "what is in the inbox lately", and how they are asked.
 *
 * UNVERIFIED AGAINST A LIVE SERVER. The names, arguments and response shapes are taken from the public `tools/list`
 * of `https://gmailmcp.googleapis.com/mcp/v1`: `search_threads` (`readOnlyHint: true`; takes `query`, `pageSize` (max 50),
 * `pageToken` and `view`; answers `threads`, each with `messageCount` and up to five of its messages, and
 * `nextPageToken`) and `get_thread` (`readOnlyHint: true`; takes `threadId` and `messageFormat`; answers every message
 * of the thread). A thread that the search gave only some messages of is read whole with `get_thread`. No authenticated
 * call has been made: the call envelope, result order, the timezone `newer_than` reads in and whether the connector's
 * scopes suffice are not confirmed. If the live answer differs, the check fails (see above) and the watcher pauses;
 * change this constant and the schemas below.
 *
 * Gmail's date operators have a day's granularity, so the search only bounds how far back one check looks, and a message
 * older than that bound (`windowMinutes`) is left out. Which message is new is decided by id, in the watcher's own state
 * (`event-sources/connector.ts`).
 */
export const GMAIL_INBOX_TOOL = {
    maxPages: 4,
    /** Threads one check may read whole (ten for each page of the search): a check that needs more fails, rather than leave messages out. */
    maxThreadReads: EVENT_MAX_MAIL_THREAD_READS,
    /** `get_thread` returns id, snippet, subject, sender, date and labels of every message, and no body. */
    messageFormat: "MINIMAL",
    name: "search_threads",
    pageSize: 50,
    /** Every watcher searches the inbox of the last two days; the owner's own terms are grouped and added with AND. */
    query: "in:inbox newer_than:2d",
    readThreadTool: "get_thread",
    /** Up to five messages per thread, each with its sender, subject, snippet, date and labels. */
    view: "THREAD_VIEW_MINIMAL",
    /** How far back `query` looks. A watcher must hand out everything it can see within this long (`EVENT_MAX_CONNECTOR_PERIOD_MINUTES`). */
    windowMinutes: 2 * 24 * 60,
} as const;

/** Every message one check can see: what the watcher keeps as its cursor must hold at least this many ids. */
export const GMAIL_INBOX_MAX_ITEMS = GMAIL_INBOX_TOOL.maxPages * GMAIL_INBOX_TOOL.pageSize;

/**
 * Messages the whole-thread reads of one check may hold together, however few of them are in the inbox or match the terms: a thread read whole
 * brings all its messages, and a check cannot be left to parse a thread of thousands.
 */
export const GMAIL_INBOX_MAX_READ_MESSAGES = GMAIL_INBOX_MAX_ITEMS * 5;

const RECONNECT_HINT = "Reconnect Gmail in Settings → Connectors";
const CONNECTION_GONE = `This Gmail connection is no longer connected. ${RECONNECT_HINT}, then turn the trigger back on.`;
const BAD_SHAPE = "Gmail answered in a form this trigger does not understand.";
const NO_SUBJECT = "Gmail did not give the subject of a message, which this trigger's search terms ask about, so it cannot tell whether the message matches.";
const NO_LABELS = "Gmail did not say which of its messages are yours, so this trigger cannot tell new mail from mail you sent.";
const TOO_MUCH_MAIL = "More mail matched than one check can read. Narrow the search terms of this trigger.";
const INCOMPLETE = "Gmail said some of its answer was left out, so this trigger cannot tell what is new.";
/** The labels Gmail puts on mail the person wrote themselves: it is never "new mail". */
const OWN_LABELS = new Set(["DRAFT", "SENT"]);
/** The label of a message that is in the inbox: an archived message of a matching thread is not new inbox mail. */
const INBOX_LABEL = "INBOX";

/**
 * One read of the inbox (the sign-in retry included) gets this long, which is under the check's lease: a read that outran the lease
 * would be failed by the scheduler while it still ran, and a second check could start beside it. A read that is over it stops with an
 * ordinary error, which backs the next check off and does not count toward the pause.
 */
export const GMAIL_READ_BUDGET_MS = 3 * 60_000;

const TOO_SLOW = "Gmail answered too slowly for one check to read the inbox.";
const UNREADABLE = "Gmail could not be read just now.";
const NOT_ANSWERING = "Gmail did not answer in time.";
const NOT_SIGNED_IN = "Gmail could not be signed in to just now.";
const TRANSIENT_OUTAGE = "Gmail is not answering just now.";
/** The messages this reader writes itself: they say nothing of what was read, so they leave as they are. */
const FIXED_ERRORS = new Set([NOT_ANSWERING, NOT_SIGNED_IN, TOO_SLOW, TRANSIENT_OUTAGE]);
const NO_DATE = "Gmail did not say when one of its messages arrived, so this trigger cannot tell new mail from old.";
const UNVERIFIABLE_TERMS =
    "The search terms of this trigger use more than a sender or a subject, which cannot be checked message by message. Edit the trigger.";
/** What a tool error says when it is an outage or a limit, which heals on its own. */
const TRANSIENT_TOOL_ERROR = /\b(?:429|5\d\d)\b|rate.?limit|quota|unavailable|time.?out|timed out|try again|temporar|overloaded|internal error|deadline/iu;

const messageSchema = z.object({
    date: z.string().optional(),
    id: z.string().min(1),
    internalDate: z.string().optional(),
    labelIds: z.array(z.string()).optional(),
    sender: z.string(),
    snippet: z.string().optional(),
    subject: z.string().optional(),
});

const searchResponseSchema = z.strictObject({
    nextPageToken: z.string().optional(),
    omittedContent: z.unknown().optional(),
    resultCountEstimate: z.union([z.string(), z.number()]).optional(),
    threads: z
        .array(
            z.strictObject({
                id: z.string().min(1),
                messageCount: z.number().optional(),
                messages: z.array(messageSchema).min(1),
                viewUrl: z.string().optional(),
            }),
        )
        .optional(),
});

const threadResponseSchema = z.strictObject({
    id: z.string().min(1),
    messageCount: z.int().nonnegative().optional(),
    // A thread the search listed has messages: an empty whole read conflicts with it and is a failed check, not "no mail".
    messages: z.array(messageSchema).min(1),
    viewUrl: z.string().optional(),
});

const searchArgumentsSchema = z.object({
    pageSize: z.int().max(GMAIL_INBOX_TOOL.pageSize),
    pageToken: z.string().optional(),
    query: z.string(),
    view: z.literal(GMAIL_INBOX_TOOL.view),
});

const readThreadArgumentsSchema = z.object({ messageFormat: z.literal(GMAIL_INBOX_TOOL.messageFormat), threadId: z.string().min(1) });

export interface InboxItem {
    id: string;
    /** Written by the person themselves (a sent message, a draft). */
    own: boolean;
    /** When it arrived, in epoch milliseconds: the internal date, else the date. A message with neither fails the check. */
    receivedAt: number;
    sender: string;
    snippet: string;
    subject: string;
    /** The tool gave no subject: `subject` is empty, which is not the same as a subject that is empty. */
    subjectMissing?: true;
}

/** The body of a tool result: its structured content, or the JSON in its first text part. A tool error or anything else throws. */
export const payloadOf = (result: unknown): unknown => {
    if (typeof result !== "object" || result === null) {
        throw new EventCheckError(BAD_SHAPE);
    }

    const { content, isError, structuredContent } = result as { content?: unknown; isError?: unknown; structuredContent?: unknown };
    const text = Array.isArray(content) ? content.find((part: unknown) => (part as { type?: unknown } | null)?.type === "text") : undefined;
    const raw = (text as { text?: unknown } | undefined)?.text;

    // Only an absent flag or `false` is a success: `true` is an error, and any other value (`"true"`, `0`, `null`) is a malformed answer, never
    // read as success with an empty payload.
    if (isError !== undefined && isError !== false) {
        if (isError !== true) {
            throw new EventCheckError(BAD_SHAPE);
        }

        // A limit or an outage reported as a tool error heals on its own: an ordinary error, not one that counts toward the pause.
        if (typeof raw === "string" && TRANSIENT_TOOL_ERROR.test(raw)) {
            throw new Error(TRANSIENT_OUTAGE);
        }

        throw new EventCheckError("Gmail reported an error for this check.");
    }

    if (structuredContent !== undefined && structuredContent !== null) {
        return structuredContent;
    }

    if (typeof raw !== "string") {
        throw new EventCheckError(BAD_SHAPE);
    }

    try {
        return JSON.parse(raw) as unknown;
    } catch {
        throw new EventCheckError(BAD_SHAPE);
    }
};

/** When a message arrived, as a number: Gmail's internal date (epoch ms), else its date header. `undefined` when neither reads. */
const receivedAtOf = (message: Pick<z.infer<typeof messageSchema>, "date" | "internalDate">): number | undefined => {
    // A blank is no time: `Number("")` reads as 0, which would make the message look older than the window and hide it.
    const stamp = message.internalDate?.trim() ? Number(message.internalDate) : NaN;
    const header = message.date === undefined ? NaN : Date.parse(message.date);
    const value = Number.isFinite(stamp) ? stamp : header;

    return Number.isFinite(value) ? value : undefined;
};

/**
 * The messages of a thread that count as inbox mail: within the search window and in the inbox, each classified by its labels. A
 * thread matches a search through any one of its messages, so what is left out here is what the thread brought along: an archived
 * message. A message that does not say which labels it has fails the check.
 */
const itemsOf = (messages: z.infer<typeof messageSchema>[], now: number): InboxItem[] => {
    const since = now - GMAIL_INBOX_TOOL.windowMinutes * 60_000;
    const items: InboxItem[] = [];

    for (const message of messages) {
        const receivedAt = receivedAtOf(message);

        if (receivedAt !== undefined && receivedAt < since) {
            continue;
        }

        if (message.labelIds === undefined) {
            throw new EventCheckError(NO_LABELS);
        }

        if (!message.labelIds.includes(INBOX_LABEL)) {
            continue;
        }

        // Not older than the window cannot be told of a message with no time, and the thread was read whole: it could be any age.
        if (receivedAt === undefined) {
            throw new EventCheckError(NO_DATE);
        }

        items.push({
            id: message.id,
            own: message.labelIds.some((label) => OWN_LABELS.has(label)),
            receivedAt,
            sender: message.sender,
            snippet: message.snippet ?? "",
            subject: message.subject ?? "",
            ...(message.subject === undefined && { subjectMissing: true as const }),
        });
    }

    return items;
};

/**
 * Whether the answer says part of it was left out. The field's shape is not confirmed against a live server, so only what plainly
 * says so counts: an empty summary (`null`, `{}`, or counts that are all zero or none) means nothing was omitted, and anything else does.
 */
const saysOmitted = (omitted: unknown): boolean => {
    // Nothing at all (absent, `null`, `false`, an empty string, zero) says nothing was left out.
    if (!omitted) {
        return false;
    }

    if (Array.isArray(omitted)) {
        return omitted.length > 0;
    }

    if (typeof omitted === "object") {
        const { omittedReasonCounts } = omitted as { omittedReasonCounts?: unknown };

        if (Array.isArray(omittedReasonCounts)) {
            return omittedReasonCounts.some((entry) => (entry as { count?: unknown } | null)?.count !== 0);
        }

        return Object.keys(omitted).length > 0;
    }

    return true;
};

/**
 * One page of an answer: every message the search gave, the threads that it did not give all of (read whole afterwards), and
 * where the next page starts. A reply with no `threads` is an empty inbox only when it says nothing else about results.
 */
export interface SearchedThread {
    /** The thread's search messages are all of it: its count is the number given. */
    complete: boolean;
    /** The messages the search says the thread has, when it says. */
    count: number | undefined;
    id: string;
    /** The ids of the messages the search gave of it. */
    ids: string[];
    /** What of those messages counts as inbox mail (read only for a complete thread). */
    items: InboxItem[];
}

/** A thread's messages must be distinct: a repeated id would pass for the count it claims and leave a message out of the map. */
const assertDistinct = (messages: { id: string }[]): void => {
    if (new Set(messages.map((message) => message.id)).size !== messages.length) {
        throw new EventCheckError(BAD_SHAPE);
    }
};

export const parseSearchThreads = (
    raw: unknown,
    now: number,
    { firstPage = true }: { firstPage?: boolean } = {},
): { incomplete: string[]; items: InboxItem[]; nextPageToken?: string; reportsMatches: boolean; threads: SearchedThread[] } => {
    const parsed = searchResponseSchema.safeParse(raw);

    if (!parsed.success) {
        throw new EventCheckError(BAD_SHAPE);
    }

    const { nextPageToken, omittedContent, resultCountEstimate, threads } = parsed.data;

    // The tool says some of its answer was left out: whether or not threads came with it, the list is not the whole inbox.
    const reportsMatches = resultCountEstimate !== undefined && (String(resultCountEstimate).trim() === "" || Number(resultCountEstimate) !== 0);
    const listsNone = (threads ?? []).length === 0;

    // No threads with matches reported is no empty inbox. A page with no list at all is malformed on any page. An empty list on a last page (an
    // empty page that gives a token to continue is followed) is refused only on the first page: the estimate is for the whole search, so a later
    // page that lists nothing may simply be the end of what the earlier ones read.
    if (saysOmitted(omittedContent) || (reportsMatches && threads === undefined) || (firstPage && reportsMatches && listsNone && nextPageToken === undefined)) {
        throw new EventCheckError(INCOMPLETE);
    }

    const incomplete: string[] = [];
    const items: InboxItem[] = [];
    const searched: SearchedThread[] = [];

    const listed = threads ?? [];

    for (const thread of listed) {
        assertDistinct(thread.messages);

        // The tool documents `messageCount` as the thread's total, and its messages as "a subset of up to 5 related messages" without saying
        // which: only a count that the given messages reach proves a thread whole. Their times prove nothing about the ones left out.
        // A count that is not the number given (more or fewer) is not proof either way: the thread is read whole.
        // A thread that is read whole offers only what that read gives: its search messages are not kept beside it, where one that has left the
        // inbox since would still reach the firing.
        // A count that is not a whole number of messages is no count: the thread is read whole, not failed, and is never taken for a thread the
        // count says is smaller. (A whole read's own count stays strict: an answer for the thread read cannot be inconsistent with itself.)
        const count = Number.isSafeInteger(thread.messageCount) && (thread.messageCount ?? -1) >= 0 ? thread.messageCount : undefined;
        const complete = count === thread.messages.length;
        const own = complete ? itemsOf(thread.messages, now) : [];

        items.push(...own);

        if (!complete) {
            incomplete.push(thread.id);
        }

        searched.push({ complete, count, id: thread.id, ids: thread.messages.map((message) => message.id), items: own });
    }

    return { incomplete, items, ...(nextPageToken && { nextPageToken }), reportsMatches, threads: searched };
};

/** Every message of a thread read whole, within the search window. */
export const parseThreadRead = (raw: unknown, now: number, threadId?: string, allIds?: string[], maxMessages = GMAIL_INBOX_MAX_READ_MESSAGES): InboxItem[] => {
    // Counted before the messages are parsed, so a thread of thousands costs a length check, not a parse.
    const given = (raw as { messages?: unknown } | null)?.messages;

    if (Array.isArray(given) && given.length > maxMessages) {
        throw new EventCheckError(TOO_MUCH_MAIL);
    }

    const parsed = threadResponseSchema.safeParse(raw);

    if (!parsed.success) {
        throw new EventCheckError(BAD_SHAPE);
    }

    assertDistinct(parsed.data.messages);

    // The answer must be for the thread that was asked for: a well-formed answer for another one is not this thread's mail.
    if (threadId !== undefined && parsed.data.id !== threadId) {
        throw new EventCheckError(BAD_SHAPE);
    }

    // A whole read that holds fewer messages than its own count is still partial: failed, never taken for the whole thread.
    if (parsed.data.messageCount !== undefined && parsed.data.messages.length !== parsed.data.messageCount) {
        throw new EventCheckError(INCOMPLETE);
    }

    allIds?.push(...parsed.data.messages.map((message) => message.id));

    return itemsOf(parsed.data.messages, now);
};

export interface InboxReads {
    getThread: (args: { threadId: string }) => Promise<unknown>;
    searchThreads: (args: { pageToken?: string; query: string }) => Promise<unknown>;
}

/**
 * Every message of the search, newest thread first, read to exhaustion: a page may be empty while `nextPageToken` is
 * set, and a thread the search gave only some messages of is read whole. A search that outruns the page budget, needs more
 * thread reads than allowed or holds more messages than the cursor can remember is a failed check, never a partial list
 * a cursor could be built on.
 */
export const readInboxPages = async (
    { getThread, searchThreads }: InboxReads,
    { deadline, filter, now }: { deadline?: number; filter?: string; now: number },
): Promise<InboxItem[]> => {
    const assertTime = () => {
        if (deadline !== undefined && Date.now() >= deadline) {
            throw new Error(TOO_SLOW);
        }
    };

    const terms = filter?.trim() ? parseMailFilter(filter) : undefined;

    // Terms stored before they were checked, or that cannot be: no message can be told to match them.
    if (filter?.trim() && terms === undefined) {
        throw new EventCheckError(UNVERIFIABLE_TERMS);
    }

    // The fixed bound, and the owner's terms with every group explicit, the form each message is checked against: an `OR` in them
    // cannot reach past the bound, and Gmail and the check read the terms the same way.
    const query = terms === undefined ? GMAIL_INBOX_TOOL.query : `${GMAIL_INBOX_TOOL.query} ${formatMailFilter(terms)}`;

    // A message the tool gave no subject: if no subject could make it match, it is left out; if it matches whatever the subject was, it is kept;
    // when the subject decides, the check fails, because a subject that was left out is not an empty one that fails to match.
    const qualifying = (found: InboxItem[]): InboxItem[] =>
        terms === undefined
            ? found
            : found.filter((item) => {
                  if (item.subjectMissing !== true) {
                      return matchesMailFilter(terms, item);
                  }

                  if (!matchesMailFilter(terms, item, true)) {
                      return false;
                  }

                  if (!matchesMailFilter(terms, item)) {
                      throw new EventCheckError(NO_SUBJECT);
                  }

                  return true;
              });
    const items = new Map<string, InboxItem>();
    let pageToken: string | undefined;
    let threadReads = 0;
    let sawMatches = false;
    let sawThreads = false;
    // What each thread read whole showed, and what each thread has put in `items`: a thread that comes up again is judged against the first,
    // and when it is read again its earlier entries are replaced by what that read gives.
    const wholeIds = new Map<string, Set<string>>();
    const itemIdsOf = new Map<string, string[]>();
    // A message is in one thread: an id given for two is a malformed answer, not mail to overwrite one with the other.
    const threadOfId = new Map<string, string>();
    const claimIds = (threadId: string, ids: string[]) => {
        for (const id of ids) {
            const owner = threadOfId.get(id);

            if (owner !== undefined && owner !== threadId) {
                throw new EventCheckError(BAD_SHAPE);
            }

            threadOfId.set(id, threadId);
        }
    };
    let messagesRead = 0;
    const keep = (threadId: string, found: InboxItem[]) => {
        const earlierIds = itemIdsOf.get(threadId) ?? [];

        for (const earlier of earlierIds) {
            items.delete(earlier);
        }

        for (const item of found) {
            items.set(item.id, item);
        }

        itemIdsOf.set(
            threadId,
            found.map((item) => item.id),
        );
    };

    for (let page = 0; page < GMAIL_INBOX_TOOL.maxPages; page += 1) {
        assertTime();

        const parsed = parseSearchThreads(payloadOf(await searchThreads({ query, ...(pageToken !== undefined && { pageToken }) })), now, {
            firstPage: page === 0,
        });

        for (const thread of parsed.threads) {
            claimIds(thread.id, thread.ids);

            const known = wholeIds.get(thread.id);

            // A thread that moved across a page boundary while the pages were read, and shows nothing its whole read did not, is not read or
            // counted again; one that shows a message the read did not have is read again, so mail that arrived since is not lost.
            // The sample is not enough to say nothing is new: the search's own count must also be no more than the read showed.
            if (known !== undefined && thread.ids.every((id) => known.has(id)) && thread.count !== undefined && thread.count <= known.size) {
                continue;
            }

            if (thread.complete && known === undefined) {
                keep(thread.id, qualifying(thread.items));

                continue;
            }

            threadReads += 1;

            if (threadReads > GMAIL_INBOX_TOOL.maxThreadReads) {
                throw new EventCheckError(TOO_MUCH_MAIL);
            }

            assertTime();

            const allIds: string[] = [];
            const whole = qualifying(
                parseThreadRead(payloadOf(await getThread({ threadId: thread.id })), now, thread.id, allIds, GMAIL_INBOX_MAX_READ_MESSAGES - messagesRead),
            );

            messagesRead += allIds.length;
            claimIds(thread.id, allIds);
            wholeIds.set(thread.id, new Set(allIds));
            keep(thread.id, whole);
        }

        if (items.size > GMAIL_INBOX_MAX_ITEMS) {
            throw new EventCheckError(TOO_MUCH_MAIL);
        }

        sawMatches ||= parsed.reportsMatches;
        sawThreads ||= parsed.threads.length > 0;

        if (parsed.nextPageToken === undefined) {
            // The search said it matched something and not one page listed a thread: that is no empty inbox, whichever page was the empty one.
            if (sawMatches && !sawThreads) {
                throw new EventCheckError(INCOMPLETE);
            }

            return [...items.values()];
        }

        pageToken = parsed.nextPageToken;
    }

    throw new EventCheckError(TOO_MUCH_MAIL);
};

/** What a 403 says when it is a limit and not a refusal. */
const RATE_LIMITED_403 = /rate.?limit|(?:daily|user).?limit|limit.?exceeded|quota|too many requests|try again/iu;
/** HTTP statuses that say "later", not "this request is wrong". */
const RETRYABLE_STATUSES = new Set([408, 425, 429]);
/** How far down a wrapped error to look for the status or code of the call that failed. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The error of a refused call, when only the owner can cure it: a 4xx other than a "later" (a missing scope, a missing endpoint, a token
 * refused after a refresh) or a JSON-RPC protocol error (method not found, invalid params). It counts toward the pause, so
 * the owner is told instead of the check backing off for ever. A timeout, a rate limit, a server error and a network failure heal
 * on their own: `undefined`, and the caller rethrows them as ordinary errors.
 */
export const refusedByGmail = (error: unknown): EventCheckError | undefined => {
    let current: unknown = error;
    // What every error down the chain says, read before any status is judged: the 403 may be on the outer error and the limit in a wrapped one.
    const said: string[] = [];

    for (let depth = 0, link: unknown = error; depth < MAX_CAUSE_DEPTH && typeof link === "object" && link !== null; depth += 1) {
        const { cause, message } = link as { cause?: unknown; message?: unknown };

        if (typeof message === "string") {
            said.push(message);
        }

        link = cause;
    }

    for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === "object" && current !== null; depth += 1) {
        const { cause, code, status, statusCode } = current as { cause?: unknown; code?: unknown; status?: unknown; statusCode?: unknown };
        const http = [statusCode, status].find((value): value is number => typeof value === "number");

        if (http !== undefined) {
            // Google reports a rate limit or an exhausted quota as a 403: that heals, and says nothing the owner can fix by reconnecting.
            if (http === 403 && said.some((text) => RATE_LIMITED_403.test(text))) {
                return undefined;
            }

            return http >= 400 && http < 500 && !RETRYABLE_STATUSES.has(http)
                ? new EventCheckError(`Gmail refused this check (HTTP ${String(http)}). ${RECONNECT_HINT} with the permissions it needs.`, { cause: error })
                : undefined;
        }

        // JSON-RPC: -32603 and -32000..-32099 are the server's own trouble; the rest of -32768..-32600 is a request it does not accept.
        if (typeof code === "number" && code >= -32_768 && code <= -32_600) {
            return code === -32_603 ? undefined : new EventCheckError(`Gmail does not accept this check's request (error ${String(code)}).`, { cause: error });
        }

        current = cause;
    }

    return undefined;
};

const withinDeadline = async <T>(promise: Promise<T>, ms: number, reason = NOT_ANSWERING): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
    });

    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
};

/** One connection, two read tools: reads the inbox with `server`'s bearer token. */
/** The time one call may take: its own limit, or what is left of the check's, whichever is less. */
const timeLeftBefore = (deadline: number): number => Math.max(1, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));

/** Stops with an ordinary error once the check's time is used: a step that comes back late must not start more work for a check already answered. */
const assertBefore = (deadline: number): void => {
    if (Date.now() >= deadline) {
        throw new Error(TOO_SLOW);
    }
};

const readWith = async (server: MCPServerConfig, filter: string | undefined, now: number, deadline: number): Promise<InboxItem[]> => {
    // A retry after a token renewal that came back late starts here: it must not open a client for a check that has already been answered.
    assertBefore(deadline);
    assertSafeMcpUrl(server.url);

    const headers = headersToRecord(server.headers);
    const creating = createMCPClient({ transport: mcpTransport(server, headers) });
    let client: Awaited<typeof creating>;

    try {
        client = await withinDeadline(creating, timeLeftBefore(deadline));
    } catch (error) {
        // The wait is over but the client may still come up: it is closed when it does, so a slow connection does not stay open.
        creating.then(async (late) => await late.close()).catch(() => undefined);

        throw error;
    }

    try {
        assertBefore(deadline);

        const tools = await withinDeadline(
            client.tools({
                schemas: {
                    [GMAIL_INBOX_TOOL.name]: { inputSchema: searchArgumentsSchema },
                    [GMAIL_INBOX_TOOL.readThreadTool]: { inputSchema: readThreadArgumentsSchema },
                },
            }),
            timeLeftBefore(deadline),
        );

        assertBefore(deadline);

        const search = tools[GMAIL_INBOX_TOOL.name]?.execute;
        const readThread = tools[GMAIL_INBOX_TOOL.readThreadTool]?.execute;

        if (!search || !readThread) {
            throw new EventCheckError("Gmail no longer offers the tools this trigger reads mail with.");
        }

        // Each call is also raced against a timer of its own: an abort signal alone can miss its deadline in a Worker, and a call that
        // never answers would hold the check past its lease before the next time check could run.
        const timeLeft = () => timeLeftBefore(deadline);
        const options = () => {
            return {
                abortSignal: AbortSignal.timeout(timeLeft()),
                context: {},
                messages: [],
                toolCallId: "connector-event-feed",
            };
        };

        return await readInboxPages(
            {
                getThread: async ({ threadId }) =>
                    await withinDeadline(readThread({ messageFormat: GMAIL_INBOX_TOOL.messageFormat, threadId }, options()) as Promise<unknown>, timeLeft()),
                searchThreads: async (args) =>
                    await withinDeadline(
                        search({ ...args, pageSize: GMAIL_INBOX_TOOL.pageSize, view: GMAIL_INBOX_TOOL.view }, options()) as Promise<unknown>,
                        timeLeft(),
                    ),
            },
            { deadline, filter, now },
        );
    } finally {
        await client.close().catch(() => {});
    }
};

/**
 * The inbox of the person's own Gmail connection `connectionId`. The grant is read again on every call: one that is gone,
 * expired or refused (after one forced refresh) is a PERMANENT failure, which pauses the watcher and tells its owner; a refusal
 * only the owner can cure counts toward the pause (`refusedByGmail`); an outage is an ordinary error, which backs the next
 * check off.
 */
const readGmailInboxUnbounded = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    config: { connectionId: string; filter?: string; now?: number },
    deadline: number,
): Promise<InboxItem[]> => {
    // The check is answered as failed when the deadline passes, but this work is not cancelled: a step that comes back after that must
    // not go on to sign in or start a read for a check that has already reported (`assertBefore`).
    const grants = (await ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as ConnectorGrant[];

    assertBefore(deadline);

    const grant = grants.find((candidate) => String(candidate.ref.id) === config.connectionId && candidate.slug === "gmail");

    if (!grant) {
        throw new EventCheckError(CONNECTION_GONE, { permanent: true });
    }

    const hooks = oauthHooksFor(ctx, grant, RECONNECT_HINT);
    let dead = false;
    const oauth: MCPServerOAuth = {
        ...hooks,
        markExpired: async () => {
            dead = true;
            await hooks.markExpired();
        },
        refresh: async () => {
            const token = await hooks.refresh();

            // No token is either a grant that is dead or a token endpoint that is down (the grant then stays usable, as `error`).
            if (token === null) {
                const current = (await ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as (ConnectorGrant & { status?: string })[];
                const row = current.find((candidate) => String(candidate.ref.id) === config.connectionId);

                dead ||= row === undefined || row.status === "expired";
            }

            return token;
        },
    };
    const outcome = await obtainAccessToken(ctx, grant, undefined, { touch: true });

    assertBefore(deadline);

    if ("error" in outcome) {
        if (outcome.expired) {
            await hooks.markExpired();

            throw new EventCheckError(CONNECTION_GONE, { permanent: true });
        }

        throw new Error(NOT_SIGNED_IN);
    }

    hooks.pairUsed(outcome.encryptedTokens);

    const server = withBearer(
        { connectorSlug: grant.slug, enabled: true, name: grant.name, oauth, protocol: grant.mcpProtocol, url: grant.mcpUrl },
        outcome.accessToken,
    );
    const now = config.now ?? Date.now();
    const renew = renewBearer(oauth);

    try {
        return await retryOnUnauthorized(
            oauth,
            server,
            async (target) => await readWith(target, config.filter, now, deadline),
            // A renewal is not started for a check whose time is already used.
            async (failed) => {
                assertBefore(deadline);

                return await renew(failed);
            },
        );
    } catch (error) {
        if (dead) {
            throw new EventCheckError(CONNECTION_GONE, { cause: error, permanent: true });
        }

        // The token could not be renewed, and the grant is not known dead (the token endpoint is down): a 401 that is not a verdict.
        if (error instanceof EventCheckError || (error instanceof Error && error.message === RECONNECT_HINT)) {
            throw error;
        }

        const refused = refusedByGmail(error);

        if (refused) {
            throw refused;
        }

        // What leaves the reader is fixed text: an error from the transport can quote what it was reading, and this one is stored and shown to the owner.
        if (error instanceof Error && FIXED_ERRORS.has(error.message)) {
            throw error;
        }

        throw new Error(UNREADABLE, { cause: error });
    }
};

/**
 * Reads the inbox as {@link readGmailInboxUnbounded} does, within {@link GMAIL_READ_BUDGET_MS} from the start, sign-in and token renewal included: a grant read, a
 * refresh or a client close that stalls cannot hold the check past its lease. The work itself is not cancelled; the check is answered
 * with an ordinary error, which backs the next check off and does not count toward the pause.
 */
export const readGmailInbox = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    config: { connectionId: string; filter?: string; now?: number },
): Promise<InboxItem[]> => {
    const deadline = Date.now() + GMAIL_READ_BUDGET_MS;

    return await withinDeadline(readGmailInboxUnbounded(ctx, userId, config, deadline), GMAIL_READ_BUDGET_MS, TOO_SLOW);
};
