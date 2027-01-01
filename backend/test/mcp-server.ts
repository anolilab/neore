/** An MCP server on this machine for the real clients, reached by any public address: a saved server may not be a local one. */
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { vi } from "vitest";

import type { MCPServerConfig } from "../lunora/chat/lib/mcp-tools";

export const PAGE_TOOL = {
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object" },
    name: "create_page",
    outputSchema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
};

interface RpcRequest {
    id?: number;
    method?: string;
    params?: { protocolVersion?: string };
}

export const startMcpServer = async () => {
    const state = {
        /** The token the server takes; any when unset. */
        acceptedToken: undefined as string | undefined,
        /** What each call answers with: a `result` or a JSON-RPC `error`. */
        answer: {} as { error?: { code: number; message: string }; result?: unknown },
        /** The token of each tool call that ran. */
        calls: [] as (string | undefined)[],
    };

    const answerTo = ({ method, params }: RpcRequest, token: string | undefined): object => {
        if (method === "initialize") {
            return { result: { capabilities: { tools: {} }, protocolVersion: params?.protocolVersion, serverInfo: { name: "pages", version: "1" } } };
        }

        if (method === "tools/list") {
            return { result: { tools: [PAGE_TOOL] } };
        }

        if (method === "tools/call") {
            state.calls.push(token);

            return state.answer;
        }

        return { error: { code: -32_601, message: "Method not found" } };
    };

    const server: Server = createServer((request, response) => {
        const parts: Buffer[] = [];

        request.on("data", (part: Buffer) => {
            parts.push(part);
        });
        request.on("end", () => {
            const text = Buffer.concat(parts).toString();
            const message = (text ? JSON.parse(text) : {}) as RpcRequest;
            const token = request.headers.authorization?.replace("Bearer ", "");
            const send = (status: number, body: object) => {
                response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ id: message.id ?? null, jsonrpc: "2.0", ...body }));
            };

            // Only a call is refused: the token died after the tools were listed. Its body is the JSON-RPC error many servers send.
            if (message.method === "tools/call" && state.acceptedToken !== undefined && token !== state.acceptedToken) {
                send(401, { error: { code: -32_001, message: "Session ended" } });
            } else if (message.id === undefined) {
                // A notification, or the client asking for a stream this server does not have.
                response.writeHead(message.method === undefined ? 405 : 202).end();
            } else {
                send(200, answerTo(message, token));
            }
        });
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const { port } = server.address() as AddressInfo;
    const { fetch } = globalThis;

    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => await fetch(`http://127.0.0.1:${String(port)}/mcp`, init));

    return Object.assign(state, {
        close: async () => {
            vi.unstubAllGlobals();
            server.closeAllConnections();
            await new Promise((resolve) => {
                server.close(resolve);
            });
        },
    });
};

/** A signed-in server whose token is `stale` until it is renewed to `fresh`. */
export const signedInServer = () => {
    const oauth = { markExpired: vi.fn(async () => {}), reconnectHint: "Sign in again", refresh: vi.fn(async () => "fresh") };
    const config: MCPServerConfig = {
        enabled: true,
        headers: [{ key: "Authorization", value: "Bearer stale" }],
        name: "Pages",
        oauth,
        protocol: "http",
        url: "https://pages.example/mcp",
    };

    return { config, oauth };
};

/** Answers a client's own form refuses, each from a tool that ran, and what the caller gets of it. */
export const UNUSUAL_ANSWERS: [string, unknown, Record<string, unknown>][] = [
    ["no structured content though the tool promises some", { content: [{ text: "created", type: "text" }] }, { content: [{ text: "created", type: "text" }] }],
    ["null for what is absent", { content: null, isError: null, structuredContent: null }, { content: [] }],
    [
        "a part without a required field, beside a good one",
        {
            content: [
                { text: "created", type: "text" },
                { data: "aGk=", type: "image" },
            ],
        },
        {
            content: [
                { text: "created", type: "text" },
                { text: '{"data":"aGk=","type":"image"}', type: "text" },
            ],
        },
    ],
    ["an error whose parts are plain text", { content: "not allowed", isError: "yes" }, { content: [{ text: "not allowed", type: "text" }], isError: true }],
];
