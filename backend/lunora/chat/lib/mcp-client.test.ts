/** One connection to a server that says what its tool answers with and then answers otherwise: the SDK's own client over HTTP. */
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { callServerTool, readListedTool, withServerClient } from "./mcp-client";

const TOOL = {
    inputSchema: { type: "object" },
    name: "create_page",
    outputSchema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
};
const TEXT_ONLY = { content: [{ text: "created", type: "text" }] };

let server: Server;
let calls: string[];

beforeEach(async () => {
    calls = [];
    server = createServer((request, response) => {
        const parts: Buffer[] = [];

        request.on("data", (part: Buffer) => {
            parts.push(part);
        });
        request.on("end", () => {
            const text = Buffer.concat(parts).toString();
            const { id, method, params } = (text ? JSON.parse(text) : {}) as {
                id?: number;
                method?: string;
                params?: { name?: string; protocolVersion?: string };
            };
            const results: Record<string, unknown> = {
                initialize: { capabilities: { tools: {} }, protocolVersion: params?.protocolVersion, serverInfo: { name: "pages", version: "1" } },
                "tools/call": TEXT_ONLY,
                "tools/list": { tools: [TOOL] },
            };

            if (method === "tools/call") {
                calls.push(params?.name ?? "");
            }

            if (id === undefined) {
                // A notification, or the client asking for a stream this server does not have.
                response.writeHead(method === undefined ? 405 : 202).end();

                return;
            }

            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, jsonrpc: "2.0", result: results[method ?? ""] }));
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const { port } = server.address() as AddressInfo;
    const { fetch } = globalThis;

    // A saved server may not be on this machine, so its public address is led to the one above.
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => await fetch(`http://127.0.0.1:${String(port)}/mcp`, init));
});

afterEach(async () => {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise((resolve) => {
        server.close(resolve);
    });
});

it("takes the answer of a tool that ran, also when it lacks the structured content the server's list promised", async () => {
    const answer = await withServerClient({ enabled: true, name: "Pages", protocol: "http", url: "https://pages.example/mcp" }, async (client) => {
        await readListedTool(client, TOOL.name);

        return await callServerTool(client, { arguments: {}, name: TOOL.name });
    });

    expect(answer).toStrictEqual(TEXT_ONLY);
    expect(calls).toStrictEqual([TOOL.name]);
});
