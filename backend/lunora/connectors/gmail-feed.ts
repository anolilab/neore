/**
 * "What mail is in this person's inbox right now", read through their own Gmail connection for an event
 * watcher (`triggers/event-sources/connector.ts`). Runs in actions only: it decrypts a grant and calls the
 * provider's hosted MCP server.
 *
 * It fails CLOSED. A response that does not match {@link responseSchema}, a tool that reports an error, a missing
 * result and a search too long to read in one check are all failed checks, never "nothing new". Only a reply
 * that is a valid, empty envelope (`{}`, which Google documents as "zero matching items") means no mail.
 *
 * It calls ONE tool, named by {@link GMAIL_INBOX_TOOL}. The client is asked for that tool alone
 * (`tools({ schemas })` lists only the names given), so a write tool cannot be reached from here.
 */
import { createMCPClient } from "@ai-sdk/mcp";
import { z } from "zod";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { renewBearer, retryOnUnauthorized, withBearer } from "../chat/lib/mcp-auth-retry";
import type { MCPServerConfig, MCPServerOAuth } from "../chat/lib/mcp-tools";
import { assertSafeMcpUrl, headersToRecord } from "../chat/lib/mcp-tools";
import { FETCH_TIMEOUT_MS } from "../lib/fetch-timeout";
import { EventCheckError } from "../triggers/event-sources/check-failure";
import type { ConnectorGrant } from "./lib/grant-runtime";
import { oauthHooksFor, obtainAccessToken } from "./lib/grant-runtime";

/**
 * The read tool that answers "what is in the inbox lately", and how it is asked.
 *
 * UNVERIFIED AGAINST A LIVE SERVER. The name, arguments and response shape are taken from the public `tools/list`
 * of `https://gmailmcp.googleapis.com/mcp/v1` (its `search_threads` is `readOnlyHint: true`, takes `query`,
 * `pageSize` (max 50), `pageToken` and `view`, and answers `threads`, each with its newest message under
 * `THREAD_VIEW_SUMMARY`, and `nextPageToken`). No authenticated call has been made: the call envelope, result
 * order, the timezone `newer_than` reads in and whether the connector's scopes suffice are not confirmed. If the
 * live answer differs, the check fails (see above) and the watcher pauses; change this constant and the schemas below.
 *
 * Gmail's date operators have a day's granularity, so the search only bounds how far back one check looks. Which
 * message is new is decided by id, in the watcher's own state (`event-sources/connector.ts`).
 */
export const GMAIL_INBOX_TOOL = {
    maxPages: 4,
    name: "search_threads",
    pageSize: 50,
    /** Every watcher searches the inbox of the last two days; the owner's own terms are appended. */
    query: "in:inbox newer_than:2d",
    /** One entry per thread: its newest message. */
    view: "THREAD_VIEW_SUMMARY",
    /** How far back `query` looks. A watcher must hand out everything it can see within this long (`EVENT_MAX_CONNECTOR_PERIOD_MINUTES`). */
    windowMinutes: 2 * 24 * 60,
} as const;

/** Every message one check can see: what the watcher keeps as its cursor must hold at least this many ids. */
export const GMAIL_INBOX_MAX_ITEMS = GMAIL_INBOX_TOOL.maxPages * GMAIL_INBOX_TOOL.pageSize;

const RECONNECT_HINT = "Reconnect Gmail in Settings → Connectors";
const CONNECTION_GONE = `This Gmail connection is no longer connected. ${RECONNECT_HINT}, then turn the trigger back on.`;
const BAD_SHAPE = "Gmail answered in a form this trigger does not understand.";
const TOO_MUCH_MAIL = "More mail matched than one check can read. Narrow the search terms of this trigger.";
/** The labels Gmail puts on mail the person wrote themselves: it is never "new mail". */
const OWN_LABELS = new Set(["DRAFT", "SENT"]);

const messageSchema = z.object({
    date: z.string().optional(),
    id: z.string().min(1),
    labelIds: z.array(z.string()).optional(),
    sender: z.string(),
    snippet: z.string().optional(),
    subject: z.string().optional(),
});

const responseSchema = z.strictObject({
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

const argumentsSchema = z.object({
    pageSize: z.int().max(GMAIL_INBOX_TOOL.pageSize),
    pageToken: z.string().optional(),
    query: z.string(),
    view: z.literal(GMAIL_INBOX_TOOL.view),
});

export interface InboxItem {
    date?: string;
    id: string;
    /** Written by the person themselves (a sent message, a draft). */
    own: boolean;
    sender: string;
    snippet: string;
    subject: string;
}

/** The body of a tool result: its structured content, or the JSON in its first text part. A tool error or anything else throws. */
export const payloadOf = (result: unknown): unknown => {
    if (typeof result !== "object" || result === null) {
        throw new EventCheckError(BAD_SHAPE);
    }

    const { content, isError, structuredContent } = result as { content?: unknown; isError?: unknown; structuredContent?: unknown };

    if (isError === true) {
        throw new EventCheckError("Gmail reported an error for this check.");
    }

    if (structuredContent !== undefined && structuredContent !== null) {
        return structuredContent;
    }

    const text = Array.isArray(content) ? content.find((part: unknown) => (part as { type?: unknown } | null)?.type === "text") : undefined;
    const raw = (text as { text?: unknown } | undefined)?.text;

    if (typeof raw !== "string") {
        throw new EventCheckError(BAD_SHAPE);
    }

    try {
        return JSON.parse(raw) as unknown;
    } catch {
        throw new EventCheckError(BAD_SHAPE);
    }
};

/** One page of an answer: the newest message of each thread, and where the next page starts. */
export const parseSearchThreads = (raw: unknown): { items: InboxItem[]; nextPageToken?: string } => {
    const parsed = responseSchema.safeParse(raw);

    if (!parsed.success) {
        throw new EventCheckError(BAD_SHAPE);
    }

    const items = (parsed.data.threads ?? []).map((thread): InboxItem => {
        const message = thread.messages.at(-1)!;

        return {
            ...(message.date !== undefined && { date: message.date }),
            id: message.id,
            own: (message.labelIds ?? []).some((label) => OWN_LABELS.has(label)),
            sender: message.sender,
            snippet: message.snippet ?? "",
            subject: message.subject ?? "",
        };
    });

    return { items, ...(parsed.data.nextPageToken && { nextPageToken: parsed.data.nextPageToken }) };
};

export type SearchThreadsCall = (args: { pageToken?: string; query: string }) => Promise<unknown>;

/**
 * Every message of the search, newest thread first, read to exhaustion: a page may be empty while `nextPageToken` is
 * set. A search that outruns the page budget is a failed check, never a partial list a cursor could be built on.
 */
export const readInboxPages = async (call: SearchThreadsCall, filter?: string): Promise<InboxItem[]> => {
    const query = [GMAIL_INBOX_TOOL.query, filter?.trim()].filter(Boolean).join(" ");
    const items = new Map<string, InboxItem>();
    let pageToken: string | undefined;

    for (let page = 0; page < GMAIL_INBOX_TOOL.maxPages; page += 1) {
        const parsed = parseSearchThreads(payloadOf(await call({ query, ...(pageToken !== undefined && { pageToken }) })));

        for (const item of parsed.items) {
            items.set(item.id, item);
        }

        if (parsed.nextPageToken === undefined) {
            return [...items.values()];
        }

        pageToken = parsed.nextPageToken;
    }

    throw new EventCheckError(TOO_MUCH_MAIL);
};

const withinDeadline = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Gmail did not answer in time.")), ms);
    });

    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
};

/** One connection, one tool: reads the inbox with `server`'s bearer token. */
const readWith = async (server: MCPServerConfig, filter: string | undefined): Promise<InboxItem[]> => {
    assertSafeMcpUrl(server.url);

    const headers = headersToRecord(server.headers);
    const client = await withinDeadline(
        createMCPClient({ transport: { type: server.protocol, url: server.url, ...(headers && { headers }) } }),
        FETCH_TIMEOUT_MS,
    );

    try {
        const tools = await withinDeadline(client.tools({ schemas: { [GMAIL_INBOX_TOOL.name]: { inputSchema: argumentsSchema } } }), FETCH_TIMEOUT_MS);
        const tool = tools[GMAIL_INBOX_TOOL.name];

        if (!tool?.execute) {
            throw new EventCheckError("Gmail no longer offers the tool this trigger reads mail with.");
        }

        const { execute } = tool;

        return await readInboxPages(
            async (args) =>
                await (execute(
                    { ...args, pageSize: GMAIL_INBOX_TOOL.pageSize, view: GMAIL_INBOX_TOOL.view },
                    { abortSignal: AbortSignal.timeout(FETCH_TIMEOUT_MS), context: {}, messages: [], toolCallId: "connector-event-feed" },
                ) as Promise<unknown>),
            filter,
        );
    } finally {
        await client.close().catch(() => {});
    }
};

/**
 * The inbox of the person's own Gmail connection `connectionId`. The grant is read again on every call: one that is gone,
 * expired or refused (after one forced refresh) is a PERMANENT failure, which pauses the watcher and tells its owner;
 * an outage is an ordinary error, which backs the next check off.
 */
export const readGmailInbox = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    config: { connectionId: string; filter?: string },
): Promise<InboxItem[]> => {
    const grants = (await ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as ConnectorGrant[];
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
    const outcome = await obtainAccessToken(ctx, grant);

    if ("error" in outcome) {
        if (outcome.expired) {
            await hooks.markExpired();

            throw new EventCheckError(CONNECTION_GONE, { permanent: true });
        }

        throw new Error("Gmail could not be signed in to just now.");
    }

    const server = withBearer(
        { connectorSlug: grant.slug, enabled: true, name: grant.name, oauth, protocol: grant.mcpProtocol, url: grant.mcpUrl },
        outcome.accessToken,
    );

    try {
        return await retryOnUnauthorized(oauth, server, async (target) => await readWith(target, config.filter), renewBearer(oauth));
    } catch (error) {
        if (dead) {
            throw new EventCheckError(CONNECTION_GONE, { cause: error, permanent: true });
        }

        throw error;
    }
};
