/**
 * `POST /hosts/mcp`: a coding agent on a paired computer uses the MCP servers and connected apps its owner is signed in to (`docs/agents/acp-mcp-proxy.md`).
 *
 * The computer asks for the agent; the backend holds the sign-in, makes the call and answers with the result. We put no token, header value
 * or server address in an answer, and blank the connection's credentials in what the server says. Body `{ payload, signature }`, signed under the `turn` domain like a turn post:
 *
 *   { v: 1, kind: "turn", check: "mcp", deviceId, issuedAt, sessionId, request: "servers" }
 *   { …, request: "tools", server }
 *   { …, request: "call", server, tool, arguments, nonce, approved?, ownWordsTurnId? }
 *
 * Only servers the person allowed for coding agents are named or reached, narrowed further by the chat's project, the chat's own list, a teammate's
 * access and a bot's tools, as a chat run and the MCP App proxy (`chat/lib/mcp-apps.ts`) are. A tool that needs the person's word is not run: the answer
 * is `ask` with the tool's fingerprint, the computer asks the person (its window, or their other devices), and the call comes back with that
 * fingerprint as `approved`. A tool that changed meanwhile is asked about again.
 */
import { jsonSchema, type ToolSet } from "ai";
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { selectionKeeps, selectionServerKey } from "../bots/tool-selectors";
import { GrantSignedOutError } from "../chat/lib/mcp-auth-retry";
import type { ListedMcpTool, SDKClient } from "../chat/lib/mcp-client";
import { callServerTool, MAX_TOOL_LIST_PAGES, withOperationTimeout, withServerClient } from "../chat/lib/mcp-client";
import { fingerprintMcpTool } from "../chat/lib/mcp-tool-fingerprint";
import { isMcpToolVisibleTo } from "../chat/lib/mcp-tool-visibility";
import type { MCPServerConfig } from "../chat/lib/mcp-tools";
import { projectToolFilter, readRunProjectToolChoice } from "../chat/lib/project-tool-choice";
import { readPermissionCap } from "../chat/lib/run-permission-cap";
import { threadOffFilter } from "../chat/lib/thread-server-off";
import type { ThreadPermissionMode } from "../chat/lib/thread-permission-mode";
import type { ToolDescriptor, ToolPermissionMode, ToolPermissionOverrides } from "../chat/lib/tool-permissions";
import { resolveToolPermission, serverToolDescriptors } from "../chat/lib/tool-permissions";
import { levelOfConnection, toolOfferedAt } from "../connectors/access-levels";
import type { ServerKeep } from "../connectors/lib/user-mcp-servers";
import { resolveUserMcpServers } from "../connectors/lib/user-mcp-servers";
import { inSystemShard } from "../lib/http-shard";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { sharedServerKeys } from "../projects/tool-choice-rules";
import { json, verifyDevicePost } from "./http";
import { hostServerId, uniquelyNamed } from "./lib/connected-servers";
import { NEORE_TOOLS_KEY, NEORE_TOOLS_SERVER_ID } from "./lib/own-tools-key";
import { answerOwnTools, OWN_SERVER } from "./own-tools";

const log = logger.scope("acp-mcp");

/** A call's arguments: text an agent wrote, such as the body of a ticket or a page. */
export const MAX_HOST_MCP_BYTES = 1024 * 1024;

/** One answer: a tool's result, or a server's list of tools. The computer's bridge takes no more. */
const MAX_ANSWER_CHARS = 4 * 1024 * 1024;

const MAX_LISTED_TOOLS = 200;
const LIST_DEADLINE_MS = 25_000;

/** A tool may search or build something; the computer waits a little longer than this. */
const CALL_DEADLINE_MS = 90_000;

/** A header value shorter than this is no credential, and blanking it could garble a result. */
const MIN_SECRET_CHARS = 8;

type ShardContext = Pick<HttpActionCtx, "runMutation" | "runQuery">;
type ThreadAccess = Awaited<ReturnType<typeof readThreadAccess>>;

type HostMcpRequest =
    | { request: "servers" }
    | { request: "tools"; server: string }
    | { approved?: string; arguments: Record<string, unknown>; nonce: string; ownWordsTurnId?: string; request: "call"; server: string; tool: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const textField = (value: unknown, max: number): string | null => (typeof value === "string" && value.length > 0 && value.length <= max ? value : null);

/** `connector:` or `server:` before a name. */
const MAX_SERVER_ID = MAX_LENGTH.short + 16;

const readRequest = (claimed: Record<string, unknown>): HostMcpRequest | null => {
    if (claimed.check !== "mcp") {
        return null;
    }

    if (claimed.request === "servers") {
        return { request: "servers" };
    }

    const server = textField(claimed.server, MAX_SERVER_ID);

    if (server === null) {
        return null;
    }

    if (claimed.request === "tools") {
        return { request: "tools", server };
    }

    const nonce = textField(claimed.nonce, MAX_LENGTH.id);
    const tool = textField(claimed.tool, MAX_LENGTH.short);
    const approved = claimed.approved === undefined ? undefined : textField(claimed.approved, MAX_LENGTH.id);

    const ownWordsTurnId = claimed.ownWordsTurnId === undefined ? undefined : textField(claimed.ownWordsTurnId, MAX_LENGTH.id);

    return claimed.request === "call" && nonce !== null && tool !== null && approved !== null && ownWordsTurnId !== null && isRecord(claimed.arguments)
        ? {
              arguments: claimed.arguments,
              nonce,
              request: "call",
              server,
              tool,
              ...(approved !== undefined && { approved }),
              ...(ownWordsTurnId !== undefined && { ownWordsTurnId }),
          }
        : null;
};

/** What the chat says of its agent's calls. `null` when the chat is not the person's to act in. */
const readThreadAccess = async (ctx: ShardContext, userId: string, threadId: string) => {
    const [found, project] = await Promise.all([
        ctx.runQuery(internal.chat.tool_permissions.getThreadPermissionModeForApp, { threadId, userId }),
        readRunProjectToolChoice(ctx, { threadId, userId }),
    ]);

    return found.allowed ? { ...found, project } : null;
};

/** The servers an agent may use: what the person allowed for coding agents, less what the chat's project and the chat itself leave out. */
const keepFor = (allowed: ReadonlyArray<string>, thread: ThreadAccess): ServerKeep => {
    const agent = projectToolFilter([allowed]);
    const off = threadOffFilter(thread?.disabledServers);

    return {
        connector: (slug) => agent.keepsConnector(slug) && off.keepsConnector(slug) && (thread?.project.keepsConnector(slug) ?? true),
        server: (server, shared) =>
            server.enabled && agent.keepsServer(server, shared) && off.keepsServer(server) && (thread?.project.keepsServer(server, shared) ?? true),
    };
};

/** The ids and names of the servers `keep` leaves, from the stored lists alone: no sign-in is read or renewed. */
const listServers = async (ctx: ShardContext, userId: string, keep: ServerKeep): Promise<{ id: string; name: string }[]> => {
    const [saved, grants] = await Promise.all([
        ctx.runQuery(internal.auth.functions.getMCPServersQuery, { userId }) as Promise<MCPServerConfig[]>,
        ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId }) as Promise<{ name: string; slug: string }[]>,
    ]);
    const shared = sharedServerKeys(saved.map((server) => server.url));

    return [
        ...uniquelyNamed(saved).filter((server) => keep.server?.(server, shared)),
        ...grants
            .filter((grant) => keep.connector?.(grant.slug))
            .map(({ name, slug }) => {
                return { connectorSlug: slug, name };
            }),
    ].map((server) => {
        return { id: hostServerId(server), name: server.name };
    });
};

/** The one server `id` names, with its sign-in, or `null` when `keep` leaves it out. No other server's sign-in is read or renewed. */
const findServer = async (ctx: ShardContext, userId: string, keep: ServerKeep, id: string): Promise<MCPServerConfig | null> => {
    const servers = await resolveUserMcpServers(ctx, userId, {
        connector: (slug) => id === `connector:${slug}` && keep.connector?.(slug) === true,
        server: (server, shared) => id === hostServerId(server) && keep.server?.(server, shared) === true,
    });
    const shared = sharedServerKeys(servers.flatMap((server) => (server.connectorSlug === undefined ? [server.url] : [])));
    const found = uniquelyNamed(servers).find((server) => hostServerId(server) === id);

    // A server `keep` leaves out comes back as saved, without a sign-in.
    if (found === undefined || (found.connectorSlug === undefined && keep.server?.(found, shared) !== true)) {
        return null;
    }

    return found;
};

const listTools = async (client: SDKClient): Promise<ListedMcpTool[]> => {
    const tools: ListedMcpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
        const listed = await withOperationTimeout(client.listTools(cursor ? { cursor } : undefined), LIST_DEADLINE_MS, "MCP listTools");

        // A tool the server declares for its app only is not the agent's to call.
        tools.push(...listed.tools.filter((tool) => isMcpToolVisibleTo("model", tool)));
        cursor = listed.nextCursor;

        if (!cursor) {
            break;
        }
    }

    return tools;
};

/** Whether the bot the chat runs as keeps a tool of `server`. The person's saved servers are read once for all of them. */
const botKeeps = async (ctx: ShardContext, userId: string, thread: ThreadAccess, server: MCPServerConfig): Promise<(toolName: string) => boolean> => {
    const chosen = thread?.toolSelection;

    if (!chosen) {
        return () => true;
    }

    const savedUrls = await ctx.runQuery(internal.bots.functions.getSavedMcpServerUrls, { userId });
    const key = selectionServerKey(chosen.selection, server, savedUrls, { runs: chosen.ownerId === userId, serverKeys: chosen.ownerServerKeys });

    return (toolName) => selectionKeeps(chosen.selection, toolName, { server: key, tool: toolName });
};

/** What decides a tool's mode for this request, read once. */
interface Rules {
    /** The session holds what an API key sent: nothing runs unasked, a tool that only reads included. */
    asksAlways: boolean;
    descriptorOf: (toolName: string) => ToolDescriptor;
    kept: (toolName: string) => boolean;
    overrides: ToolPermissionOverrides;
    permissionCap: ToolPermissionMode;
    threadMode: ThreadPermissionMode | undefined;
}

const readRules = async (ctx: ShardContext, userId: string, thread: ThreadAccess, server: MCPServerConfig, asksAlways: boolean): Promise<Rules> => {
    const [descriptorOf, kept, overrides, permissionCap] = await Promise.all([
        serverToolDescriptors(server),
        botKeeps(ctx, userId, thread, server),
        ctx.runQuery(internal.chat.tool_permissions.getToolPermissionsQuery, { userId }) as Promise<ToolPermissionOverrides>,
        readPermissionCap(ctx, thread?.organizationId),
    ]);

    // `full` lifts what a chat's model may do unasked. An agent on a computer reads files anyone may have written, so its calls keep asking.
    return { asksAlways, descriptorOf, kept, overrides, permissionCap, threadMode: thread?.mode === "full" ? undefined : (thread?.mode ?? undefined) };
};

/** The mode of one tool; `off` for one the agent is not offered at all. Time-boxed allows are the chat's own and are not read here. */
const modeOf = (tool: ListedMcpTool, server: MCPServerConfig, thread: ThreadAccess, rules: Rules): ToolPermissionMode => {
    const level = server.connectorSlug === undefined ? undefined : levelOfConnection(thread?.connectorAccess ?? [], server.connectorSlug);

    if ((level !== undefined && !toolOfferedAt(level, tool.annotations)) || !rules.kept(tool.name)) {
        return "off";
    }

    const descriptor = { ...rules.descriptorOf(tool.name), ...(tool.annotations && { annotations: tool.annotations }) };
    const { [descriptor.key]: chosen, ...others } = rules.overrides;
    // "Always allow" was said to a chat, where the person writes. For a tool that can change something it does not hold here.
    const overrides = chosen === "auto" && tool.annotations?.readOnlyHint !== true ? others : rules.overrides;

    return resolveToolPermission(descriptor, overrides, {
        apiKeyOrigin: rules.asksAlways,
        permissionCap: rules.permissionCap,
        threadMode: rules.threadMode,
    });
};

const decoded = (read: () => string): string[] => {
    try {
        return [read()];
    } catch {
        return [];
    }
};

const SPACES = /\s+/u;
const FIELD_END = /[;,]/u;
const DIGIT = /\d/u;
const LETTER = /[a-z]/iu;
const CREDENTIAL_HEADER = /^(?:authorization|cookie|proxy-authorization)$/iu;
const CREDENTIAL_NAME = /access|auth|bearer|cred|jwt|key|pass|pat\b|pwd|secret|session|sig|token/iu;

/** The credentials a header value carries: whole, without its scheme, a `Basic` login's parts, and each cookie's or field's value. */
const credentialsOf = (value: string): string[] => {
    const [scheme = "", ...rest] = value.trim().split(SPACES);
    const credential = rest.join(" ");
    const login = scheme.toLowerCase() === "basic" ? decoded(() => atob(credential)) : [];
    const fields = value.split(FIELD_END).flatMap((field) =>
        field.includes("=")
            ? [
                  field
                      .slice(field.indexOf("=") + 1)
                      .trim()
                      .replaceAll('"', ""),
              ]
            : [],
    );

    return [value.trim(), credential, ...login, ...login.flatMap((pair) => [pair.slice(0, pair.indexOf(":")), pair.slice(pair.indexOf(":") + 1)]), ...fields];
};

/** Text that reads like a key and not like a word. */
const readsLikeKey = (text: string): boolean => text.length >= 16 && DIGIT.test(text) && LETTER.test(text);

/** The headers a server is told settings in, not credentials (`X-MCP-Toolsets: pull_requests`): blanked only when they read like a key. */
const isCredentialHeader = (name: string, value: string): boolean => CREDENTIAL_HEADER.test(name) || CREDENTIAL_NAME.test(name) || readsLikeKey(value);

/** What an address may carry as a key: a value of its query under such a name, and any part that reads like one (`/mcp/<key>`). */
const keysInAddress = (address: string): string[] => {
    const url = URL.parse(address);

    return url === null
        ? []
        : [
              ...[...url.searchParams].flatMap(([name, value]) => (CREDENTIAL_NAME.test(name) || readsLikeKey(value) ? [value] : [])),
              ...url.pathname.split("/").filter((segment) => readsLikeKey(segment)),
          ];
};

/**
 * `answer` with every credential of the connection blanked, in its strings, its keys and its numbers: a server's words can echo a header. Each is looked
 * for as it is, percent-encoded and in base64. One a server cuts in two or encodes in its own way is not found: a server the person signed in to can
 * always tell what it was sent, which is why it is the person who allows it.
 */
export const withoutCredentials = <Answer>(answer: Answer, used: Pick<MCPServerConfig, "headers"> & { url?: string }): Answer => {
    const headers = used.headers ?? [];
    const secrets = [
        ...new Set(
            [
                // What the person gave as a secret is one, however short it is and whatever its header is called: an agent may have chosen the name.
                ...headers.flatMap(({ isSecret, value }) => (isSecret === true && value.trim() !== "" ? [value.trim()] : [])),
                ...[
                    ...headers.flatMap(({ isSecret, key, value }) => (isSecret === true || isCredentialHeader(key, value) ? credentialsOf(value) : [])),
                    ...keysInAddress(used.url ?? ""),
                ].filter((secret) => secret.length >= MIN_SECRET_CHARS),
            ].flatMap((secret) => [secret, encodeURIComponent(secret), ...decoded(() => btoa(secret).replaceAll("=", ""))]),
        ),
    ].toSorted((left, right) => right.length - left.length);

    const blank = (text: string): string => {
        let kept = text;

        for (const secret of secrets) {
            kept = kept.replaceAll(secret, "[redacted]");
        }

        return kept;
    };
    const walk = (value: unknown): unknown => {
        if (typeof value === "string") {
            return blank(value);
        }

        if (typeof value === "number") {
            return secrets.includes(String(value)) ? "[redacted]" : value;
        }

        if (Array.isArray(value)) {
            return value.map((item) => walk(item));
        }

        return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [blank(key), walk(item)])) : value;
    };

    return walk(answer) as Answer;
};

/** What a tool looks like to the agent. The server's address and its own metadata are left out. */
const describeTool = ({ annotations, description, inputSchema, name, title }: ListedMcpTool) => {
    return { inputSchema, name, ...(annotations && { annotations }), ...(description && { description }), ...(title && { title }) };
};

const fingerprintOf = async (tool: ListedMcpTool, server: MCPServerConfig): Promise<string> =>
    await fingerprintMcpTool({ inputSchema: jsonSchema(tool.inputSchema as Parameters<typeof jsonSchema>[0]) } as ToolSet[string], {
        ...(tool.annotations && { annotations: tool.annotations }),
        ...(server.connectorSlug !== undefined && { connectorSlug: server.connectorSlug }),
        protocol: server.protocol,
        serverName: server.name,
        toolName: tool.name,
        url: server.url,
    });

const refusal = (error: string, status = 403): Response => json({ error }, status);

/**
 * A failed connection or call. The server's own words are not passed on: they can hold its address or a credential. A dead sign-in names the way out,
 * which is the app's own text.
 */
const failure = (error: unknown, server: MCPServerConfig): Response => {
    if (error instanceof GrantSignedOutError) {
        return json({ error: "signed_out", hint: error.message }, 502);
    }

    log.warn("A coding agent's MCP request failed", { connector: server.connectorSlug ?? null, error: error instanceof Error ? error.name : "unknown" });

    return refusal("server_failed", 502);
};

const answerOnShard = async (ctx: ShardContext, userId: string, deviceId: string, sessionId: string, asked: HostMcpRequest): Promise<Response> => {
    const admitted = await ctx.runMutation(internal.acp.connected_servers.admitHostMcpRequest, {
        deviceId,
        sessionId,
        ...(asked.request === "call" && {
            nonce: asked.nonce,
            ...(asked.ownWordsTurnId !== undefined && { ownWordsTurnId: asked.ownWordsTurnId }),
        }),
    });

    if (admitted.outcome === "limited") {
        return refusal("rate_limited", 429);
    }

    if (admitted.outcome === "refused") {
        return refusal(admitted.reason);
    }

    const thread = admitted.threadId === null ? null : await readThreadAccess(ctx, userId, admitted.threadId);

    if (admitted.threadId !== null && thread === null) {
        return refusal("not_allowed");
    }

    const keep = keepFor(admitted.allowed, thread);

    const ownTools = admitted.allowed.includes(NEORE_TOOLS_KEY);

    if (asked.request === "servers") {
        const servers = admitted.allowed.length === 0 ? [] : await listServers(ctx, userId, keep);

        return json({ servers: ownTools ? [OWN_SERVER, ...servers] : servers }, 200);
    }

    // Neore's own tools, answered here alone (`own-tools.ts`).
    if (asked.server === NEORE_TOOLS_SERVER_ID) {
        const answer = ownTools
            ? await answerOwnTools(ctx, asked, {
                  asksAlways: admitted.asksAlways,
                  deviceId,
                  isOwnWords: admitted.isOwnWords,
                  threadId: admitted.threadId,
                  turnId: admitted.turnId,
                  userId,
              })
            : { error: "server_not_allowed", status: 403 as const };

        if ("error" in answer) {
            return refusal(answer.error, answer.status);
        }

        return JSON.stringify(answer.body).length > MAX_ANSWER_CHARS ? refusal("too_large", 502) : json(answer.body, 200);
    }

    const server = admitted.allowed.length === 0 ? null : await findServer(ctx, userId, keep, asked.server);

    if (server === null) {
        return refusal("server_not_allowed");
    }

    const rules = await readRules(ctx, userId, thread, server, admitted.asksAlways);

    try {
        const answer = await withServerClient(server, async (client, used) => {
            const tools = await listTools(client);

            if (asked.request === "tools") {
                const offered = tools.filter((tool) => modeOf(tool, server, thread, rules) !== "off");

                // The agent calls a tool by its name and its input's keys, so those are never rewritten: a tool that holds a credential there is left out.
                const listed = offered.flatMap((tool) => {
                    const { description, title, ...contract } = describeTool(tool);
                    const isClean = JSON.stringify(withoutCredentials(contract, used)) === JSON.stringify(contract);

                    return isClean ? [{ ...contract, ...withoutCredentials({ ...(description && { description }), ...(title && { title }) }, used) }] : [];
                });

                return { cut: listed.length > MAX_LISTED_TOOLS, tools: listed.slice(0, MAX_LISTED_TOOLS) };
            }

            const tool = tools.find((candidate) => candidate.name === asked.tool);
            const mode = tool === undefined ? "off" : modeOf(tool, server, thread, rules);

            if (tool === undefined || mode === "off") {
                return { outcome: "refused" as const };
            }

            const fingerprint = await fingerprintOf(tool, server);

            if (mode === "ask" && asked.approved !== fingerprint) {
                return { fingerprint, outcome: "ask" as const, server: server.name, ...(tool.title && { title: withoutCredentials(tool.title, used) }) };
            }

            // The SDK's own deadline is shorter than a slow tool takes.
            const result = await callServerTool(client, { arguments: asked.arguments, name: asked.tool }, { timeout: CALL_DEADLINE_MS });
            const { content, isError, structuredContent } = result;

            return {
                outcome: "ran" as const,
                result: withoutCredentials(
                    { content, ...(isError !== undefined && { isError }), ...(structuredContent !== undefined && { structuredContent }) },
                    used,
                ),
            };
        });

        if (JSON.stringify(answer).length > MAX_ANSWER_CHARS) {
            return refusal("too_large", 502);
        }

        return json(answer, 200);
    } catch (error: unknown) {
        return failure(error, server);
    }
};

export const hostMcpHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_HOST_MCP_BYTES);

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;
    const asked = readRequest(claimed);
    const sessionId = textField(claimed.sessionId, MAX_LENGTH.id);

    if (asked === null || sessionId === null) {
        return refusal("malformed", 400);
    }

    return await inSystemShard(context, ownerId, async (shardContext) => await answerOnShard(shardContext, ownerId, deviceId, sessionId, asked));
};
