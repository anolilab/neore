import type { JSONValue } from "@ai-sdk/provider";
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { getCurrentUserInternal } from "../../auth/lib/helper";
import type { RunToolSelection } from "../../bots/run-tool-selection";
import { selectionKeeps, selectionServerKey } from "../../bots/tool-selectors";
import { type ConnectorAccessLevel, levelOfConnection, strictestLevel, toolOfferedAt } from "../../connectors/access-levels";
import type { ServerKeep } from "../../connectors/lib/user-mcp-servers";
import { findUserMcpServer, findUserMcpServerIdentity } from "../../connectors/lib/user-mcp-servers";
import { callOnShard } from "../../lib/cross-shard";
import { toolsLogger } from "../../lib/logger";
import { sharedServerKeys } from "../../projects/tool-choice-rules";
import { projectToolFilter } from "./project-tool-choice";
import { threadOffFilter } from "./thread-server-off";
import { checkRateLimit } from "../../lib/rate-limiter";
import { threadShardFor } from "../../lib/thread-shard";
import { renewBearer, retryOnUnauthorized } from "./mcp-auth-retry";
import type { MCPServerConfig } from "./mcp-tools";
import { assertSafeMcpUrl, headersToRecord } from "./mcp-tools";
import { clampThreadMode } from "../../auth/lib/thread-mode-ceiling";
import type { ThreadPermissionMode } from "./thread-permission-mode";
import type { ToolAnnotationHints, ToolDescriptor, ToolPermissionMode, ToolPermissionOverrides } from "./tool-permissions";
import { isSendOrPayKey } from "./send-pay-tools";
import { clampToolPermission, isToolPermissionMode, resolveToolPermission, toolPermissionKey } from "./tool-permissions";
import type { RequestPermissionCap } from "./run-permission-cap";
import { readPermissionCap, readRequestPermissionCap, readRunCeiling } from "./run-permission-cap";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * The CALLER's server by name: their own saved servers (with the token of a
 * sign-in) and their connected connectors. The grant's token is attached here,
 * server-side, and never leaves this worker — the iframe only ever names a
 * server.
 */
const findServerConfig = async (context: HttpActionCtx, userId: string, serverName: string, keep?: ServerKeep): Promise<MCPServerConfig | null> =>
    await findUserMcpServer(context, userId, serverName, keep);

type SDKClient = Awaited<ReturnType<typeof createSDKClient>>;

/**
 * Run `operation` on a connected client; an OAuth-backed server answering 401
 * gets ONE refreshed token (`retryOnUnauthorized`). Without one, the error
 * names the way out.
 */
const withServerClient = async <T>(config: MCPServerConfig, operation: (client: SDKClient) => Promise<T>): Promise<T> => {
    const run = async (target: MCPServerConfig): Promise<T> => {
        const client = await createSDKClient(target);

        try {
            return await operation(client);
        } finally {
            await client.close().catch(() => {});
        }
    };

    return config.oauth ? await retryOnUnauthorized(config.oauth, config, run, renewBearer(config.oauth)) : await run(config);
};

/** Pages of `tools/list` read while looking for one tool's annotations. */
const MAX_TOOL_LIST_PAGES = 10;

/** The annotations the server declares for `toolName`, or undefined when it does not list the tool. */
const readToolAnnotations = async (client: SDKClient, toolName: string): Promise<ToolAnnotationHints | undefined> => {
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
        const listed = await withOperationTimeout(client.listTools(cursor ? { cursor } : undefined), OPERATION_TIMEOUT_MS, "MCP listTools");
        const tool = listed.tools.find((candidate) => candidate.name === toolName);

        if (tool) {
            return tool.annotations ?? {};
        }

        cursor = listed.nextCursor;

        if (!cursor) {
            return undefined;
        }
    }

    return undefined;
};

/**
 * An MCP App iframe's call runs under the same mode the model would get
 * (`resolveToolPermission`), so the proxy is no way around it. The user's
 * override decides when there is one — before anything connects. Otherwise the
 * server's annotations do, which needs a `tools/list` on the call's own
 * connection; a tool the server does not list resolves as unannotated, `ask`.
 */
const descriptorFor = (config: Pick<MCPServerConfig, "connectorSlug" | "name">, toolName: string): ToolDescriptor =>
    config.connectorSlug
        ? { key: toolPermissionKey("connector", toolName, config.connectorSlug), source: "connector" }
        : { key: toolPermissionKey("mcp", toolName, config.name), source: "mcp" };

/**
 * The mode of the thread an app is shown in, read for the caller. `denied` when the caller cannot reach that thread. A read that
 * fails is `denied` too: the proxy cannot tell the thread's mode, and the automatic defaults are not the safe guess.
 *
 * `full` is not passed on. It turns `ask` defaults into `auto`, which is the model's turn to take; an app iframe is not a turn, and
 * the proxy cannot ask anyone, so a tool that needs approval stays refused here under `full` too.
 */
/**
 * What an app call reads from its thread: the mode it runs under, the teammate's connection levels (`connectors/access.ts`),
 * and the organization whose cap holds it.
 */
interface ThreadAppAccess {
    connectorAccess: { connectorSlug: string; level: ConnectorAccessLevel }[];
    /** The servers the owner turned off for the chat (`threads.disabledConnectors`), read on the thread's shard: an app's calls to them are refused. */
    disabledServers: string[];
    mode: ThreadPermissionMode | undefined;
    organizationId: string | null;
    /** The project the chat belongs to, read on the thread's shard: the person's choice of servers for it narrows the app's calls. */
    projectId: string | null;
    /** The selection of the bot the chat runs as (`bots/tool-selectors.ts`) and the bot's owner, read on the thread's own shard. */
    toolSelection: RunToolSelection | null;
}

const threadModeFor = async (context: HttpActionCtx, userId: string, threadId: string): Promise<ThreadAppAccess | "denied"> => {
    // A shared thread's row lives on its OWNER's shard, not the caller's (the servers and credentials stay on the caller's). The
    // query re-checks the caller's grant there, so crossing only moves where the thread is read.
    const found = await (async () => {
        const args = { threadId, userId };
        const shardKey = await threadShardFor(context, userId, threadId);

        return shardKey === userId
            ? await context.runQuery(internal.chat.tool_permissions.getThreadPermissionModeForApp, args)
            : await callOnShard(internal.chat.tool_permissions.getThreadPermissionModeForApp, args, { shardKey });
    })().catch((error: unknown) => {
        // Denied as before, but recorded: a failure here would otherwise read as a refused chat, with nothing left for an operator to find.
        toolsLogger.warn("[MCP] Thread permission mode lookup failed for an app call; denied:", error, { threadId, userId });

        return null;
    });

    if (!found?.allowed) {
        return "denied";
    }

    return {
        connectorAccess: found.connectorAccess,
        disabledServers: found.disabledServers,
        mode: found.mode === "full" ? undefined : (found.mode ?? undefined),
        organizationId: found.organizationId,
        projectId: found.projectId,
        toolSelection: found.toolSelection,
    };
};

/**
 * Whether the bot an app call runs under keeps the tool (`bots/tool-selectors.ts`). The chat's bot when the call names the chat.
 * A call that names none (a client from before the chat was sent) cannot tell which bot it is under, so it is refused when
 * any of the caller's bots has a selection. A failed read refuses it too, as `unavailable`: the call is not run, but the
 * reason is a lookup to retry, not an excluded tool. Never more tools than the bot chose.
 */
const botKeepsAppTool = async (
    context: HttpActionCtx,
    userId: string,
    thread: ThreadAppAccess | undefined,
    serverConfig: Pick<MCPServerConfig, "connectorSlug" | "url">,
    toolName: string,
): Promise<"kept" | "refused" | "unavailable"> => {
    const verdict = (keeps: boolean): "kept" | "refused" => (keeps ? "kept" : "refused");

    try {
        if (!thread) {
            return verdict(!(await context.runQuery(internal.bots.functions.hasBotWithToolSelection, { userId })));
        }

        if (!thread.toolSelection) {
            return "kept";
        }

        // The caller's saved servers tell whether the key stands for this server alone, as in the run (`selectionServerKey`); for
        // a collaborator, an owner's edited address strips only a server the owner also saved.
        // Read so that a failure throws (and denies): an empty list would read as no duplicate address.
        const savedUrls = await context.runQuery(internal.bots.functions.getSavedMcpServerUrls, { userId });
        const { ownerId, ownerServerKeys, selection } = thread.toolSelection;

        return verdict(
            selectionKeeps(selection, toolName, {
                server: selectionServerKey(selection, serverConfig, savedUrls, { runs: ownerId === userId, serverKeys: ownerServerKeys }),
                tool: toolName,
            }),
        );
    } catch (error: unknown) {
        toolsLogger.warn("[MCP] Bot tool selection lookup failed for an app call; denied:", error, { userId });

        return "unavailable";
    }
};

/** What a narrowing of the servers (the caller's choice for the chat's project, the chat's own list) says of an app call, and which servers to set up when it narrows. */
interface KeepVerdict {
    keep?: ServerKeep;
    verdict: "kept" | "refused" | "unavailable";
}

/**
 * What the app's server name stands for: the caller's own saved server (which wins a name clash, as it does where the server is
 * resolved), else a connected app's slug, else nothing (left to the 404 the call answers next). `saved` is the list already read, and
 * the grants are read only when no saved server has the name. Throws when a read fails.
 */
const namedAppServer = async (
    context: HttpActionCtx,
    userId: string,
    serverName: string,
    saved: ReadonlyArray<{ name: string; url: string }>,
): Promise<{ saved: { name: string; url: string } } | { slug: string } | null> => {
    const own = saved.find((server) => server.name === serverName);

    if (own) {
        return { saved: own };
    }

    const grants = (await context.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as { name: string; slug: string }[];
    const grant = grants.find((candidate) => candidate.name === serverName);

    return grant === undefined ? null : { slug: grant.slug };
};

/**
 * Whether the caller's own choice of servers for the project of the chat the app is shown in keeps the server (`projects/tool-choice.ts`).
 * Decided from the stored lists alone, before the server's token is read or refreshed, and handing back what to set up: a server left out
 * gets no token. A call that names no chat cannot tell its project, so it is refused when the caller keeps a choice for a project they
 * can still read. Every read here THROWS when it fails (`getSavedServerList`, never `getMCPServersQuery`, which answers `[]`), and a
 * failed read refuses as `unavailable`. Never more servers than the person chose.
 */
const projectKeepsAppServer = async (context: HttpActionCtx, userId: string, thread: ThreadAppAccess | undefined, serverName: string): Promise<KeepVerdict> => {
    try {
        if (!thread) {
            return { verdict: (await context.runQuery(internal.projects.tool_choice.hasProjectToolChoice, { userId })) ? "refused" : "kept" };
        }

        if (!thread.projectId) {
            return { verdict: "kept" };
        }

        const keys = await context.runQuery(internal.projects.tool_choice.getProjectToolKeys, { projectId: thread.projectId, userId });

        if (keys === null) {
            return { verdict: "kept" };
        }

        const saved = await context.runQuery(internal.projects.tool_choice.getSavedServerList, { userId });
        const shared = sharedServerKeys(saved.map((server) => server.url));
        const filter = projectToolFilter([keys]);
        // The lookup judges each server with the shared addresses of the list it resolves itself, not the set of this first read.
        const keep: ServerKeep = { connector: filter.keepsConnector, server: filter.keepsServer };
        const target = await namedAppServer(context, userId, serverName, saved);

        if (target === null) {
            return { keep, verdict: "kept" };
        }

        const kept = "saved" in target ? filter.keepsServer({ url: target.saved.url }, shared) : filter.keepsConnector(target.slug);

        return { keep, verdict: kept ? "kept" : "refused" };
    } catch (error: unknown) {
        toolsLogger.warn("[MCP] Project tool choice lookup failed for an app call; denied:", error, { userId });

        return { verdict: "unavailable" };
    }
};

/**
 * Whether the owner turned the server off for the chat the app is shown in (`threads.disabledConnectors`, `chat/lib/thread-server-off.ts`).
 * Decided from the stored list alone, before the server's token is read or renewed, and handing back what to set up: a server turned off
 * gets no token. A call that names no chat has no list to read and is left as it was. Reads that fail THROW (`getSavedServerList`, never
 * `getMCPServersQuery`) and refuse as `unavailable`; a list the thread read could not get denies the chat altogether. Only narrows.
 */
const threadOffKeepsAppServer = async (
    context: HttpActionCtx,
    userId: string,
    thread: ThreadAppAccess | undefined,
    serverName: string,
): Promise<KeepVerdict> => {
    if (!thread || thread.disabledServers.length === 0) {
        return { verdict: "kept" };
    }

    try {
        const filter = threadOffFilter(thread.disabledServers);
        const keep: ServerKeep = { connector: filter.keepsConnector, server: filter.keepsServer };
        const saved = await context.runQuery(internal.projects.tool_choice.getSavedServerList, { userId });
        const target = await namedAppServer(context, userId, serverName, saved);

        if (target === null) {
            return { keep, verdict: "kept" };
        }

        const kept = "saved" in target ? filter.keepsServer({ name: target.saved.name }) : filter.keepsConnector(target.slug);

        return { keep, verdict: kept ? "kept" : "refused" };
    } catch (error: unknown) {
        toolsLogger.warn("[MCP] Servers turned off for the chat could not be read for an app call; denied:", error, { userId });

        return { verdict: "unavailable" };
    }
};

/** A server must pass both tests: what the project's choice keeps and what the chat leaves on. */
const bothKeep = (first: ServerKeep | undefined, second: ServerKeep | undefined): ServerKeep | undefined =>
    first === undefined || second === undefined
        ? (first ?? second)
        : {
              connector: (slug) => (first.connector?.(slug) ?? true) && (second.connector?.(slug) ?? true),
              server: (server, shared) => (first.server?.(server, shared) ?? true) && (second.server?.(server, shared) ?? true),
          };

/**
 * The level the call's connection has for its teammate: the thread's, or, for a call that names no thread, the strictest any of the
 * caller's teammates has on it. Fails closed: a lookup that fails is `none`, never the default.
 */
const connectorLevelFor = async (
    context: HttpActionCtx,
    userId: string,
    thread: ThreadAppAccess | undefined,
    connectorSlug: string,
): Promise<ConnectorAccessLevel> => {
    if (thread) {
        return levelOfConnection(thread.connectorAccess, connectorSlug);
    }

    try {
        const rows = await context.runQuery(internal.connectors.access.listUserConnectorAccessForSlug, { connectorSlug, userId });

        return strictestLevel(rows.map((row) => row.level));
    } catch (error: unknown) {
        toolsLogger.warn("[MCP] Connector access lookup failed for an app call; denied:", error, { connectorSlug, userId });

        return "none";
    }
};

const annotatedToolMode = async (
    client: SDKClient,
    descriptor: ToolDescriptor,
    toolName: string,
    permissionCap: ToolPermissionMode,
    threadMode: ThreadPermissionMode | undefined,
): Promise<{ member: ToolPermissionMode; mode: ToolPermissionMode }> => {
    const annotations = await readToolAnnotations(client, toolName);
    const described = { ...descriptor, ...(annotations && { annotations }) };

    // The member's own choice (their tool permissions under the thread's mode), and the mode the organization's cap leaves of it.
    return {
        member: resolveToolPermission(described, undefined, { threadMode }),
        mode: resolveToolPermission(described, undefined, { permissionCap, threadMode }),
    };
};

/**
 * Why a proxied call was refused, or null to let it run. `ask` is refused too:
 * approval is a pause in the model's run (`needsApproval`), and an iframe's call
 * has no run to pause and no one to ask — running it would be auto-approval.
 */
const refusalFor = (
    mode: ToolPermissionMode,
    toolName: string,
    { member, permissionCap, sendsOrPays }: { member: ToolPermissionMode; permissionCap: ToolPermissionMode; sendsOrPays?: boolean },
): string | null => {
    // The organization's policy is the reason when changing the member's own setting would change nothing: the cap
    // lowered the mode, the cap is `off`, or the tool is at `ask` under a cap that would hold "Allow" at `ask` anyway.
    if (member !== mode || (permissionCap !== "auto" && (permissionCap === "off" || mode === "ask"))) {
        return `Tool "${toolName}" is limited by your organization's tool policy, so an MCP App cannot run it`;
    }

    if (mode === "off") {
        return `Tool "${toolName}" is turned off in your tool permissions`;
    }

    // A stored "Allow" is ignored for these (`send-pay-tools.ts`), so it is not offered as a way out.
    if (mode === "ask" && sendsOrPays) {
        return `Tool "${toolName}" can send or pay, so it needs your approval before each call, which an MCP App cannot ask for. Ask for it in the chat, where you can approve the call`;
    }

    if (mode === "ask") {
        return `Tool "${toolName}" needs your approval before each call, which an MCP App cannot ask for. Ask for it in the chat, or set it to "Allow" in your tool permissions`;
    }

    return null;
};

/** Why an app call is refused when the caller's space could not be told (`RequestPermissionCap.unresolved`). */
const UNRESOLVED_SPACE_REFUSALS: Record<NonNullable<RequestPermissionCap["unresolved"]>, (toolName: string) => string> = {
    session: (toolName) => `Your sign-in could not be confirmed, so an MCP App cannot run tool "${toolName}". Sign in again, then retry`,
    unavailable: (toolName) => `Your tool permissions could not be checked just now, so an MCP App cannot run tool "${toolName}". Try again in a moment`,
};

const CONNECT_TIMEOUT_MS = 10_000;
const OPERATION_TIMEOUT_MS = 25_000;

/** Create a connected `@modelcontextprotocol/sdk` Client for the given server. */
const createSDKClient = async (config: MCPServerConfig) => {
    // Defense-in-depth SSRF check — even if a user saves a config with a
    // private/loopback/CGNAT/multicast URL (or one that resolves to such
    // ranges via a hostname literal that escaped write-time validation),
    // refuse to connect at use-time. The Worker runtime cannot do forward
    // DNS resolution so a malicious DNS record pointing example.com →
    // 10.0.0.1 still slips through here. Egress controls and platform
    // allowlists are the second layer. The guard is the one every other
    // connection uses, so an address that carries a login is refused here too.
    assertSafeMcpUrl(config.url);

    const headers = headersToRecord(config.headers);
    const url = new URL(config.url);

    // Dynamic imports keep bundle size down and isolate Node-specific code
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

    let transport;

    if (config.protocol === "sse") {
        const { SSEClientTransport } = await import("@modelcontextprotocol/sdk/client/sse.js");

        transport = new SSEClientTransport(url, headers ? { requestInit: { headers } } : undefined);
    } else {
        const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

        transport = new StreamableHTTPClientTransport(url, headers ? { requestInit: { headers } } : undefined);
    }

    const client = new Client({ name: "anole-chat-mcp-proxy", version: "1.0.0" });

    const connectTimeout = new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("MCP server connection timed out")), CONNECT_TIMEOUT_MS);
    });

    try {
        await Promise.race([client.connect(transport), connectTimeout]);
    } catch (error) {
        // Ensure transport resources are released even if connect fails
        await client.close().catch(() => {});
        throw error;
    }

    return client;
};

/** Standard 401 response for unauthenticated requests. */
const unauthorized = (): Response => Response.json({ error: "Not authenticated" }, { headers: { "Content-Type": "application/json" }, status: 401 });

/** Per-user proxy rate limit; returns a 429 Response on exhaust, null on pass. */
const enforceProxyRateLimit = async (context: HttpActionCtx, userId: string, plan?: string): Promise<Response | null> => {
    const tier = plan === "premium" || plan === "ultra" ? "premium" : "free";
    const result = await checkRateLimit(context, `mcp/proxy:${tier}`, {
        key: userId,
        throws: false,
    });

    if (result.ok) return null;

    return Response.json({ error: "MCP proxy rate limit exceeded" }, { status: 429 });
};

/** Race a promise against a hard timeout, ensuring no operation outlives the limit. */
const withOperationTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });

    try {
        return await Promise.race([promise, timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

/** Authenticate the incoming request and return the user, or null. */
const authenticate = async (context: HttpActionCtx): Promise<{ _id: string } | null> => {
    try {
        return (await getCurrentUserInternal(context)) as { _id: string } | null;
    } catch (error: unknown) {
        const message = (error as Error)?.message ?? "";

        if (message.includes("OIDC token") || message.includes("token claim")) {
            return null;
        }

        throw error;
    }
};

// ---------------------------------------------------------------------------
// HTTP Action: Fetch a ui:// resource from an MCP server
// ---------------------------------------------------------------------------

/**
 * POST /mcp/resource
 * Body: { serverName: string; uri: string }
 *
 * Fetches a ui:// (or any other) resource URI from the named MCP server and
 * returns the ReadResourceResult JSON.  Used by McpAppView on the frontend to
 * load the HTML for the sandboxed iframe without exposing auth headers.
 */
export const readMCPResourceHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const user = await authenticate(context);

    if (!user) {
        return unauthorized();
    }

    const rateLimited = await enforceProxyRateLimit(context, user._id);

    if (rateLimited) return rateLimited;

    let body: { serverName?: string; uri?: string };

    try {
        body = (await request.json()) as typeof body;
    } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { serverName, uri } = body;

    if (!serverName || !uri) {
        return Response.json({ error: "Missing serverName or uri" }, { status: 400 });
    }

    const serverConfig = await findServerConfig(context, user._id, serverName);

    if (!serverConfig) {
        return Response.json({ error: `MCP server "${serverName}" not found` }, { status: 404 });
    }

    try {
        const result = await withServerClient(
            serverConfig,
            async (client) => await withOperationTimeout(client.readResource({ uri }), OPERATION_TIMEOUT_MS, "MCP readResource"),
        );

        return Response.json(result, { headers: { "Content-Type": "application/json" } });
    } catch (error: unknown) {
        return Response.json({ error: (error as Error)?.message ?? "Failed to read resource" }, { status: 502 });
    }
};

// ---------------------------------------------------------------------------
// HTTP Action: Proxy a tool call from an MCP App iframe
// ---------------------------------------------------------------------------

/**
 * POST /mcp/tool
 * Body: { serverName: string; toolName: string; arguments: Record<string, unknown> }
 *
 * Proxies a tools/call request from an MCP App iframe back to the actual MCP
 * server.  The AppRenderer's onCallTool callback uses this endpoint so that
 * auth credentials never leave the server.
 */
export const callMCPToolFromAppHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const user = await authenticate(context);

    if (!user) {
        return unauthorized();
    }

    const rateLimited = await enforceProxyRateLimit(context, user._id);

    if (rateLimited) return rateLimited;

    let body: { arguments?: Record<string, JSONValue>; serverName?: string; threadId?: string; toolName?: string };

    try {
        body = (await request.json()) as typeof body;
    } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { arguments: toolArgs = {}, serverName, threadId, toolName } = body;

    if (!serverName || !toolName) {
        return Response.json({ error: "Missing serverName or toolName" }, { status: 400 });
    }

    // Both are read before the server is resolved: an app call runs only at `auto`, so under any lower cap every call is
    // refused, and no credential is refreshed and no server is contacted for it. The chat the app is shown in gives its mode
    // and the organization it is filed or was started in; the session gives the space the caller is in. A call that names
    // no chat (a client from before the chat was sent) is capped by the session alone, as before, so it keeps working unless
    // one of the caller's bots has a tool selection (`botKeepsAppTool`).
    const [thread, { cap: requestCap, organizationId: requestOrganizationId, unresolved }] = await Promise.all([
        threadId ? threadModeFor(context, user._id, threadId) : undefined,
        readRequestPermissionCap(context, user._id),
    ]);

    if (thread === "denied") {
        return Response.json({ error: "This chat is not available to you" }, { status: 403 });
    }

    // The caller's space could not be told, so no organization's policy is the reason: say what would get the call through.
    if (unresolved) {
        return Response.json({ error: UNRESOLVED_SPACE_REFUSALS[unresolved](toolName) }, { status: 403 });
    }

    // The stricter of the chat's organization's cap and the session's holds, so switching spaces cannot lift a chat's cap.
    const permissionCap = thread ? clampToolPermission(requestCap, await readPermissionCap(context, thread.organizationId)) : requestCap;

    if (permissionCap !== "auto") {
        const identity = await findUserMcpServerIdentity(context, user._id, serverName);

        if (!identity) {
            return Response.json({ error: `MCP server "${serverName}" not found` }, { status: 404 });
        }

        const capOverrides = (await context.runQuery(internal.chat.tool_permissions.getToolPermissionsQuery, { userId: user._id })) as ToolPermissionOverrides;
        // Only a tool the member switched off is refused for their own setting; any other mode is held below `auto` by the cap.
        const member = capOverrides[descriptorFor(identity, toolName).key] === "off" ? "off" : permissionCap;

        return Response.json({ error: refusalFor(clampToolPermission(member, permissionCap), toolName, { member, permissionCap }) }, { status: 403 });
    }

    // The person's own choice for the chat's project, before the server's sign-in is read or renewed: a server left out gets no token.
    const { keep, verdict: projectVerdict } = await projectKeepsAppServer(context, user._id, thread, serverName);

    if (projectVerdict === "unavailable") {
        return Response.json({ error: "This project's servers could not be checked. Try again in a moment." }, { status: 503 });
    }

    if (projectVerdict === "refused") {
        return Response.json(
            {
                error: thread
                    ? `${serverName} is not used by this project's chats`
                    : `${serverName} needs the chat it was opened in: update the app and try again`,
            },
            { status: 403 },
        );
    }

    // The owner's list of servers turned off for the chat, judged the same way and before the sign-in is read: a server turned off gets no token.
    const { keep: offKeep, verdict: offVerdict } = await threadOffKeepsAppServer(context, user._id, thread, serverName);

    if (offVerdict === "unavailable") {
        return Response.json({ error: "This chat's servers could not be checked. Try again in a moment." }, { status: 503 });
    }

    if (offVerdict === "refused") {
        return Response.json({ error: `${serverName} is turned off for this chat` }, { status: 403 });
    }

    const serverConfig = await findServerConfig(context, user._id, serverName, bothKeep(keep, offKeep));

    if (!serverConfig) {
        return Response.json({ error: `MCP server "${serverName}" not found` }, { status: 404 });
    }

    // The app's call runs under the thread's mode, as the model's calls do: the proxy is no way around a supervised thread. A call
    // that names no thread (a client built before the thread was sent) has no thread mode, so it gets the default: a read-only tool
    // runs, and one that would ask is refused, since no person is there to answer it.
    // The chat's mode is already held at its own space's ceiling (`getThreadPermissionModeForApp`); the session's space holds it too,
    // as it does the cap, and a call naming no chat takes the default mode under that ceiling. A failed read is the lowest ceiling.
    const requestCeiling = await readRunCeiling(context, requestOrganizationId ?? null, user._id);
    const threadMode = clampThreadMode(thread?.mode, requestCeiling) ?? undefined;

    // The teammate's access to this connection. `none` runs nothing; `read_only` runs only what the server marks read only, checked
    // against its own list inside the connection below. A server the user added alone has no connection, so no access applies.
    const access = serverConfig.connectorSlug ? await connectorLevelFor(context, user._id, thread, serverConfig.connectorSlug) : undefined;

    if (access === "none") {
        return Response.json({ error: `Your teammate's access to ${serverConfig.name} is set to none` }, { status: 403 });
    }

    // The bot the chat runs as narrows what its apps may call, as it narrows the model's tools.
    const botVerdict = await botKeepsAppTool(context, user._id, thread, serverConfig, toolName);

    if (botVerdict === "unavailable") {
        return Response.json({ error: `The bot's tools could not be checked for "${toolName}". Try again in a moment.` }, { status: 503 });
    }

    if (botVerdict === "refused") {
        return Response.json(
            {
                error: thread
                    ? `Tool "${toolName}" is not among this bot's tools`
                    : `Tool "${toolName}" needs the chat it was opened in: update the app and try again`,
            },
            { status: 403 },
        );
    }

    const overrides = (await context.runQuery(internal.chat.tool_permissions.getToolPermissionsQuery, { userId: user._id })) as ToolPermissionOverrides;
    const descriptor = descriptorFor(serverConfig, toolName);
    const chosen = isToolPermissionMode(overrides[descriptor.key]) ? resolveToolPermission(descriptor, overrides, { permissionCap, threadMode }) : undefined;
    const memberChosen = chosen === undefined ? undefined : resolveToolPermission(descriptor, overrides, { threadMode });
    const sendsOrPays = isSendOrPayKey(descriptor.key);
    const refusedUpFront = chosen && memberChosen && refusalFor(chosen, toolName, { member: memberChosen, permissionCap, sendsOrPays });

    if (refusedUpFront) {
        return Response.json({ error: refusedUpFront }, { status: 403 });
    }

    try {
        const outcome = await withServerClient(serverConfig, async (client) => {
            if (access === "read_only" && !toolOfferedAt(access, await readToolAnnotations(client, toolName))) {
                return { refused: `Tool "${toolName}" can change data, and your teammate's access to ${serverConfig.name} is read only` };
            }

            const annotated = chosen ? undefined : await annotatedToolMode(client, descriptor, toolName, permissionCap, threadMode);
            const refused = annotated ? refusalFor(annotated.mode, toolName, { member: annotated.member, permissionCap, sendsOrPays }) : null;

            if (refused) {
                return { refused };
            }

            return {
                result: await withOperationTimeout(client.callTool({ arguments: toolArgs, name: toolName }), OPERATION_TIMEOUT_MS, "MCP callTool"),
            };
        });

        if ("refused" in outcome) {
            return Response.json({ error: outcome.refused }, { status: 403 });
        }

        return Response.json(outcome.result, { headers: { "Content-Type": "application/json" } });
    } catch (error: unknown) {
        return Response.json({ error: (error as Error)?.message ?? "Failed to call tool" }, { status: 502 });
    }
};
