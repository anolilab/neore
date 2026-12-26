/**
 * MCP Tools Integration
 *
 * Connects to user-configured MCP servers and retrieves their tools
 * for injection into the chat agent's tool set.
 *
 * Uses `@ai-sdk/mcp` for lightweight MCP client connections.
 */
import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

import { toolsLogger } from "../../lib/logger";
import { urlCarriesLogin } from "../../lib/url-login";
import { validateDomain } from "../tools/utilities";
import { createAuthRetrySession, renewBearer, retryOnUnauthorized } from "./mcp-auth-retry";
import { createProgressCall, runWithProgressCall } from "./mcp-progress";
import type { ToolProgressSink } from "./mcp-progress";
import { attachProgressTokens, attachTaskMeta } from "./mcp-progress-transport";
import type { McpTaskMeta } from "./mcp-task-meta";
import { fingerprintMcpTool } from "./mcp-tool-fingerprint";
import { mcpPermissionOwner } from "./mcp-tool-key";
import { mcpRuntimeToolName } from "./mcp-tool-name";
import { isMcpToolVisibleTo } from "./mcp-tool-visibility";
import { mcpTransport } from "./mcp-transport";
import type { ToolAnnotationHints } from "./tool-permissions";
import { readMcpAnnotations } from "./tool-permissions";

/**
 * MCP server configuration from user preferences
 */
export interface MCPServerConfig {
    /** Set when the server is a connected connector (`connectors/lib/grant-runtime.ts`); its tools are keyed `connector:<slug>:<tool>`. */
    connectorSlug?: string;
    enabled: boolean;
    headers?: { key: string; value: string }[];
    icon?: string;
    name: string;
    /**
     * Set when the bearer token came from an OAuth grant (a connector, or a
     * user's server they signed in to). A 401 then gets ONE refresh-and-retry
     * (`mcp-auth-retry.ts`) before the grant is declared expired. Runtime-only:
     * never persisted.
     */
    oauth?: MCPServerOAuth;
    protocol: "sse" | "http";
    url: string;
}

export interface MCPServerOAuth {
    /** Declare the grant dead (a fresh token was refused too). */
    markExpired: () => Promise<void>;
    /** Whether the grant's stored state says the person must sign in again: a row read. Absent on a server that cannot say. */
    needsSignIn?: () => Promise<boolean>;
    /** The user-facing way out, e.g. "Reconnect Notion in Settings → Connectors". */
    reconnectHint: string;
    /** Force a token refresh. The new access token, or `null` when the grant cannot be revived (already marked). */
    refresh: () => Promise<string | null>;
}

/** Where an MCP runtime tool came from. The runtime name alone cannot say. */
export interface MCPToolDescriptor {
    /** Untrusted hints the server declared (`metadata.annotations`). */
    annotations?: ToolAnnotationHints;
    /** The connector this tool came through, if any. */
    connectorSlug?: string;
    /** Where the tool's calls go, a connector's included (`mcpToolOrigin`): unlike `url`, set for every server. */
    endpoint: string;
    /**
     * What the tool was when listed (`mcp-tool-fingerprint.ts`): an approval continuation compares it with the server's current one.
     * Absent when it could not be hashed: a pause then does not pin the tool, and a continuation finding it absent does not run the call.
     */
    fingerprint?: string;
    /** The server's part of the tool's permission key, for a server that is not a connector (`mcp-tool-key.ts`). */
    permissionOwner?: string;
    /** How the calls travel (`mcpToolOrigin`): the same address over another transport is another server. */
    protocol: MCPServerConfig["protocol"];
    serverName: string;
    toolName: string;
    /** The saved server's address, for a server that is not a connector: two servers can share a name, so trust is keyed on the pair. */
    url?: string;
}

/**
 * Result of connecting to MCP servers
 */
interface MCPToolsResult {
    /** MCP clients that need to be closed after streaming */
    clients: MCPClient[];
    /** Runtime tool name -> the server and tool it stands for. One entry per key of `tools`. */
    descriptors: Map<string, MCPToolDescriptor>;
    /** Errors from servers that failed to connect */
    errors: { error: string; serverName: string }[];
    /** Combined tool set from all connected MCP servers */
    tools: ToolSet;
}

/**
 * Convert user-configured headers array to a Record.
 */
export const headersToRecord = (headers?: { key: string; value: string }[]): Record<string, string> | undefined => {
    if (!headers || headers.length === 0) {
        return undefined;
    }

    const record: Record<string, string> = {};

    for (const { key, value } of headers) {
        record[key] = value;
    }

    return record;
};

export interface MCPConnection {
    client: MCPClient;
    tools: ToolSet;
}

/** Why an address with a login in it is refused, worded for the person who saved it (`testMCPServer` shows it in Settings). */
const MCP_URL_LOGIN_REFUSAL = "MCP server URL is not allowed: put credentials in a header, not in the URL";

/**
 * The SSRF guard for every outbound MCP connection. The URL is user-supplied
 * (`aiUserPreferences.mcpServers`, or the test dialog), the connection runs from
 * the backend Worker, and its error text goes back to the caller — so a private,
 * loopback or metadata address must never be dialled. Same rule as the
 * browser/fetch tools (`validateDomain`).
 */
export const assertSafeMcpUrl = (url: string): void => {
    const blocked = validateDomain(url);

    if (blocked) {
        throw new Error(`MCP server URL is not allowed: ${blocked}`);
    }

    // A secret in the address is stored and logged as plain text; a header value is kept encrypted (`aiUserPreferences.mcpSecretHeaders`).
    if (urlCarriesLogin(url)) {
        throw new Error(MCP_URL_LOGIN_REFUSAL);
    }
};

/** The tools a server lists for the model: without those it declares for its app only. */
const modelToolsOf = (tools: ToolSet): ToolSet => Object.fromEntries(Object.entries(tools).filter(([, tool]) => isMcpToolVisibleTo("model", tool)));

/** Connect and list tools, once. Throws on failure, closing the half-open client. */
const connectOnce = async (config: MCPServerConfig, timeoutMs: number, task?: McpTaskMeta): Promise<MCPConnection> => {
    assertSafeMcpUrl(config.url);

    const headers = headersToRecord(config.headers);

    const client = await createMCPClient({ transport: mcpTransport(config, headers) });

    attachProgressTokens(client);
    attachTaskMeta(client, task);

    try {
        // Get tools with a timeout to avoid hanging on unresponsive servers
        const toolsPromise = client.tools().then(modelToolsOf);
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error(`Tool discovery timed out after ${timeoutMs}ms`)), timeoutMs);
        });

        return { client, tools: await Promise.race([toolsPromise, timeoutPromise]) };
    } catch (error) {
        await client.close().catch(() => {});
        throw error;
    }
};

/**
 * Connect to a single MCP server and retrieve its tools. An OAuth-backed server
 * answering 401 gets one refreshed token before the grant is declared expired.
 * Returns null if connection fails.
 */
const connectToMCPServer = async (config: MCPServerConfig, timeoutMs = 10_000, task?: McpTaskMeta): Promise<MCPConnection | null> => {
    try {
        const connection = config.oauth
            ? await retryOnUnauthorized(config.oauth, config, async (target) => await connectOnce(target, timeoutMs, task), renewBearer(config.oauth))
            : await connectOnce(config, timeoutMs, task);

        toolsLogger.debug(`[MCP] Connected to "${config.name}" - discovered ${Object.keys(connection.tools).length} tools`);

        return connection;
    } catch (error: any) {
        toolsLogger.error(`[MCP] Failed to connect to "${config.name}":`, error?.message || error);

        return null;
    }
};

type Tool = ToolSet[string];

/** How long a finished call waits for its progress rows to be written before it hands its result back anyway. */
export const PROGRESS_FINISH_DEADLINE_MS = 2000;

/** `promise`, or nothing once `ms` has passed: progress is display only, so a stalled write never holds a tool's result. */
const settleWithin = async (promise: Promise<void>, ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        await Promise.race([
            promise,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

/**
 * `tool` reporting the server's progress to `sink` while it runs. The call's id
 * is its `progressToken`; the reports stop, and the row's progress with them,
 * when the call returns or throws.
 */
const withProgress = (tool: Tool, label: { serverName: string; toolName: string }, sink: ToolProgressSink): Tool => {
    const run = tool.execute;

    if (!run) {
        return tool;
    }

    const execute: NonNullable<Tool["execute"]> = async (input, options) => {
        const toolCallId = options?.toolCallId;

        if (!toolCallId) {
            return await run(input, options);
        }

        const progress = sink({ ...label, toolCallId });
        const call = createProgressCall({ onProgress: progress.push, token: toolCallId });

        try {
            return await runWithProgressCall(call, async () => await run(input, options));
        } finally {
            call.release();
            await settleWithin(progress.finish(), PROGRESS_FINISH_DEADLINE_MS);
        }
    };

    return { ...tool, execute } as Tool;
};

export interface GetMCPToolsOptions {
    /** Where a running call's progress goes. Omit it (no stream to show it on) and tools run exactly as before. */
    progress?: ToolProgressSink;
    /** The task whose run makes the calls: named in each call's metadata (`mcp-task-meta.ts`). */
    task?: McpTaskMeta;
}

/**
 * Connect to all enabled MCP servers and return their combined tools.
 *
 * IMPORTANT: The returned clients MUST be closed after streaming completes
 * by calling `closeMCPClients(result.clients)`.
 */
export const getMCPTools = async (servers: MCPServerConfig[], { progress, task }: GetMCPToolsOptions = {}): Promise<MCPToolsResult> => {
    const enabledServers = servers.filter((s) => s.enabled);

    if (enabledServers.length === 0) {
        return { clients: [], descriptors: new Map(), errors: [], tools: {} };
    }

    toolsLogger.debug(`[MCP] Connecting to ${enabledServers.length} MCP server(s)...`);

    const results = await Promise.allSettled(enabledServers.map((server) => connectToMCPServer(server, undefined, task)));

    const tools: ToolSet = {};
    const taken = { has: (name: string) => Object.hasOwn(tools, name) };
    const listed: { fingerprint: () => Promise<string>; runtimeName: string; source: Omit<MCPToolDescriptor, "fingerprint"> }[] = [];
    const clients: MCPClient[] = [];
    const errors: { error: string; serverName: string }[] = [];

    for (const [i, result] of results.entries()) {
        const server = enabledServers[i];

        if (!server) {
            continue;
        }

        if (result?.status === "fulfilled" && result.value) {
            const { client, tools: serverTools } = result.value;

            clients.push(client);

            const permissionOwner = server.connectorSlug ? undefined : await mcpPermissionOwner(server.name, server.url);

            // What a tool of this server is, hashed from the tool as its server listed it (`mcp-tool-fingerprint.ts`).
            const identify = async (toolName: string, tool: Tool): Promise<string> => {
                const annotations = readMcpAnnotations(tool);

                return await fingerprintMcpTool(tool, {
                    ...(annotations && { annotations }),
                    ...(server.connectorSlug && { connectorSlug: server.connectorSlug }),
                    protocol: server.protocol,
                    serverName: server.name,
                    toolName,
                    url: server.url,
                });
            };

            // The hash of each tool as FIRST listed, made once: the listing records it and a reconnect compares against it.
            const firstPrints = new Map<string, Promise<string>>();
            // Keyed by the relisted tool object, so a later reconnect's new objects are judged afresh.
            const verdicts = new WeakMap<Tool, Promise<boolean>>();
            const firstPrint = async (toolName: string, tool: Tool): Promise<string> => {
                const known = firstPrints.get(toolName) ?? identify(toolName, tool);

                firstPrints.set(toolName, known);

                return await known;
            };

            // Mid-run 401 → one refresh and one fresh client for the whole
            // server, which joins `clients` so the caller's `closeMCPClients`
            // closes it too. A retry runs only a tool the reconnect lists unchanged.
            const session = createAuthRetrySession(
                server,
                serverTools,
                async (config) => {
                    const retry = await connectOnce(config, 10_000, task);

                    clients.push(retry.client);

                    return retry;
                },
                async (toolName, first, relisted) => {
                    // A reconnect's tool set stays the same for the rest of the run: each relisted tool is judged once.
                    const verdict = verdicts.get(relisted) ?? (async () => (await identify(toolName, relisted)) === (await firstPrint(toolName, first)))();

                    verdicts.set(relisted, verdict);

                    return await verdict;
                },
            );

            for (const [toolName, tool] of Object.entries(serverTools)) {
                const runtimeName = mcpRuntimeToolName(server.name, toolName, taken);
                const annotations = readMcpAnnotations(tool);

                const wrapped = session.wrap(toolName, tool);

                tools[runtimeName] = progress ? withProgress(wrapped, { serverName: server.name, toolName }, progress) : wrapped;
                listed.push({
                    fingerprint: async () => await firstPrint(toolName, tool),
                    runtimeName,
                    source: {
                        ...(annotations && { annotations }),
                        ...(server.connectorSlug && { connectorSlug: server.connectorSlug }),
                        endpoint: server.url,
                        ...(permissionOwner !== undefined && { permissionOwner }),
                        protocol: server.protocol,
                        serverName: server.name,
                        toolName,
                        ...(!server.connectorSlug && { url: server.url }),
                    },
                });
            }
        } else {
            const errorMessage = result?.status === "rejected" ? result.reason?.message || String(result.reason) : "Connection returned null";

            errors.push({ error: errorMessage, serverName: server.name });
        }
    }

    // Hashed from the tool as its server listed it, before any wrapper. A tool that cannot be hashed keeps working, unpinned,
    // until a reconnect: a retry on it is refused, since nothing can show it is unchanged (`createAuthRetrySession`).
    const fingerprints = await Promise.all(
        listed.map(
            async ({ fingerprint, source }) =>
                await fingerprint().catch((error: unknown) => {
                    toolsLogger.warn(`[MCP] Could not fingerprint "${source.toolName}" of "${source.serverName}":`, error);

                    return undefined;
                }),
        ),
    );
    const descriptors = new Map<string, MCPToolDescriptor>(
        listed.map(({ runtimeName, source }, index) => {
            const fingerprint = fingerprints[index];

            return [runtimeName, { ...source, ...(fingerprint !== undefined && { fingerprint }) }];
        }),
    );

    toolsLogger.debug(`[MCP] Total MCP tools available: ${Object.keys(tools).length} from ${clients.length} server(s)`);

    if (errors.length > 0) {
        toolsLogger.warn(`[MCP] ${errors.length} server(s) failed to connect:`, errors);
    }

    return { clients, descriptors, errors, tools };
};

/**
 * Result of testing a single MCP server connection
 */
export interface MCPTestResult {
    /** Error message if connection failed */
    error?: string;
    /** Time in ms to connect and discover tools */
    latencyMs: number;
    /** Whether the connection was successful */
    ok: boolean;
    /** Tool names discovered on the server */
    tools: string[];
}

/**
 * Test a single MCP server connection and return discovered tool names.
 * Connects, discovers tools, then immediately disconnects.
 */
export const testMCPServer = async (config: MCPServerConfig): Promise<MCPTestResult> => {
    // A saved address from before logins in the address were refused stays stored: say why it stopped connecting, not "Connection failed".
    if (urlCarriesLogin(config.url)) {
        return { error: MCP_URL_LOGIN_REFUSAL, latencyMs: 0, ok: false, tools: [] };
    }

    const start = Date.now();

    try {
        const result = await connectToMCPServer(config, 15_000);

        if (!result) {
            return { error: "Connection failed", latencyMs: Date.now() - start, ok: false, tools: [] };
        }

        const toolNames = Object.keys(result.tools);

        // Immediately close — this is just a health check
        try {
            await result.client.close();
        } catch {
            // Ignore close errors during health check
        }

        return { latencyMs: Date.now() - start, ok: true, tools: toolNames };
    } catch (error: any) {
        return { error: error?.message || String(error), latencyMs: Date.now() - start, ok: false, tools: [] };
    }
};

/**
 * Safely close all MCP clients.
 * Should be called after streaming completes.
 */
export const closeMCPClients = async (clients: MCPClient[]): Promise<void> => {
    if (clients.length === 0) {
        return;
    }

    const closeResults = await Promise.allSettled(clients.map((c) => c.close()));

    for (const result of closeResults) {
        if (result.status === "rejected") {
            toolsLogger.warn(`[MCP] Error closing client:`, result.reason?.message || result.reason);
        }
    }

    toolsLogger.debug(`[MCP] Closed ${clients.length} MCP client(s)`);
};

/**
 * Closes the clients, then waits for `settle`. The close needs no database, so a `settle` stalled on a write
 * must not keep the clients open; `settle` still runs, and its failure still propagates, when the close throws.
 */
export const closeMCPClientsThenSettle = async (clients: MCPClient[], settle: () => Promise<void>): Promise<void> => {
    try {
        await closeMCPClients(clients);
    } finally {
        await settle();
    }
};
