/**
 * One connection to one MCP server outside a model's run: the MCP App proxy (`mcp-apps.ts`) and the proxy of coding agents on a paired
 * computer (`acp/mcp-proxy.ts`). The server's sign-in is attached by the caller, on this Worker, and never leaves it.
 */
import type { jsonSchemaValidator, JsonSchemaValidatorResult } from "@modelcontextprotocol/sdk/validation";

import { renewBearer, retryOnUnauthorized } from "./mcp-auth-retry";
import type { MCPServerConfig } from "./mcp-tools";
import { assertSafeMcpUrl, headersToRecord } from "./mcp-tools";
import { mcpFetch } from "./mcp-transport";

const CONNECT_TIMEOUT_MS = 10_000;

export const OPERATION_TIMEOUT_MS = 25_000;

/**
 * Makes no checker for a tool's answers. The client makes one from each output schema as it lists the tools, and its own makes code, which a Worker
 * does not run, so the list of every server with such a tool would fail. Nothing here reads an answer by its schema ({@link callServerTool}).
 */
const NO_OUTPUT_CHECK: jsonSchemaValidator = {
    getValidator<T>() {
        return (input: unknown): JsonSchemaValidatorResult<T> => {
            return { data: input as T, errorMessage: undefined, valid: true };
        };
    },
};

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
    const requestInit = headers && { headers };

    // Dynamic imports keep bundle size down and isolate Node-specific code
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

    let transport;

    if (config.protocol === "sse") {
        const { SSEClientTransport } = await import("@modelcontextprotocol/sdk/client/sse.js");

        transport = new SSEClientTransport(url, { fetch: mcpFetch, requestInit });
    } else {
        const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

        transport = new StreamableHTTPClientTransport(url, { fetch: mcpFetch, requestInit });
    }

    const client = new Client({ name: "anole-chat-mcp-proxy", version: "1.0.0" }, { jsonSchemaValidator: NO_OUTPUT_CHECK });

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

/** Race a promise against a hard timeout, ensuring no operation outlives the limit. */
export const withOperationTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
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

export type SDKClient = Awaited<ReturnType<typeof createSDKClient>>;

/**
 * Run `operation` on a connected client; an OAuth-backed server answering 401
 * gets ONE refreshed token (`retryOnUnauthorized`). Without one, the error
 * names the way out. `used` is the server with the credentials of this connection.
 */
export const withServerClient = async <T>(config: MCPServerConfig, operation: (client: SDKClient, used: MCPServerConfig) => Promise<T>): Promise<T> => {
    const run = async (target: MCPServerConfig): Promise<T> => {
        const client = await createSDKClient(target);

        try {
            return await operation(client, target);
        } finally {
            await client.close().catch(() => {});
        }
    };

    return config.oauth ? await retryOnUnauthorized(config.oauth, config, run, renewBearer(config.oauth)) : await run(config);
};

/** Pages of `tools/list` read while looking for one tool. */
export const MAX_TOOL_LIST_PAGES = 10;

export type ListedMcpTool = Awaited<ReturnType<SDKClient["listTools"]>>["tools"][number];

/** `toolName` as the server lists it, or undefined when it does not. */
export const readListedTool = async (client: SDKClient, toolName: string): Promise<ListedMcpTool | undefined> => {
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
        const listed = await withOperationTimeout(client.listTools(cursor ? { cursor } : undefined), OPERATION_TIMEOUT_MS, "MCP listTools");
        const tool = listed.tools.find((candidate) => candidate.name === toolName);

        if (tool) {
            return tool;
        }

        cursor = listed.nextCursor;

        if (!cursor) {
            return undefined;
        }
    }

    return undefined;
};

/**
 * Calls a tool and returns the server's answer as it is. Not the client's own `callTool`: once the tools were listed, that one refuses an answer
 * without the structured content the tool's output schema promises, after the tool has run, and the caller would try a write again.
 */
export const callServerTool = async (client: SDKClient, params: { arguments: Record<string, unknown>; name: string }, options?: { timeout?: number }) => {
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");

    return await client.request({ method: "tools/call", params }, CallToolResultSchema, options);
};
