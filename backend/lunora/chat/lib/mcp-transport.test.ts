/**
 * The real `@ai-sdk/mcp` client over a `fetch` as strict as a Worker's. The other suites replace the client, which is how every MCP
 * server and connected app could fail in the deployed app with all of them green.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { createMCPClient } from "@ai-sdk/mcp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ANSWER_BYTES, mcpFetch, mcpTransport } from "./mcp-transport";

const URL_OF_SERVER = "https://mcp.example.com/mcp";

type RpcRequest = { id?: number; method: string; params?: { arguments?: { text?: string }; protocolVersion?: string } };

const answerTo = ({ method, params }: RpcRequest): unknown => {
    if (method === "initialize") {
        return { capabilities: { tools: {} }, protocolVersion: params?.protocolVersion, serverInfo: { name: "echo", version: "1" } };
    }

    if (method === "tools/list") {
        return { tools: [{ inputSchema: { properties: { text: { type: "string" } }, type: "object" }, name: "echo" }] };
    }

    return { content: [{ text: `echo: ${params?.arguments?.text ?? ""}`, type: "text" }] };
};

const seen: { authorization: string | null; url: string }[] = [];
let redirectTo: string | undefined;

/** What a Worker's `fetch` refuses, checked on 2026-12-26 in workerd: a call as another object's method, and `redirect: "error"`. */
async function workerFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
    }

    if (init?.redirect === "error") {
        throw new TypeError('Invalid redirect value. Use "follow" or "manual".');
    }

    seen.push({ authorization: new Headers(init?.headers).get("authorization"), url: String(input) });

    if (redirectTo !== undefined) {
        return new Response(null, { headers: { location: redirectTo }, status: 307 });
    }

    if (init?.method !== "POST") {
        return new Response(null, { status: 405 });
    }

    const request = JSON.parse(String(init.body)) as RpcRequest;

    return request.id === undefined ? new Response(null, { status: 202 }) : Response.json({ id: request.id, jsonrpc: "2.0", result: answerTo(request) });
}

describe("mcpTransport", () => {
    beforeEach(() => {
        seen.length = 0;
        redirectTo = undefined;
        vi.stubGlobal("fetch", workerFetch);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("connects, lists and calls a tool in a Worker, with the server's headers", async () => {
        const client = await createMCPClient({ transport: mcpTransport({ protocol: "http", url: URL_OF_SERVER }, { Authorization: "Bearer token" }) });
        const tools = await client.tools();

        await expect(tools["echo"]?.execute({ text: "hi" }, { messages: [], toolCallId: "call_1" } as never)).resolves.toMatchObject({
            content: [{ text: "echo: hi" }],
        });
        expect(seen.every(({ authorization }) => authorization === "Bearer token")).toBe(true);
        await client.close();
    });

    it("refuses a redirect, and never takes the token to the other address", async () => {
        redirectTo = "https://elsewhere.example/mcp";

        await expect(createMCPClient({ transport: mcpTransport({ protocol: "http", url: URL_OF_SERVER }, { Authorization: "Bearer token" }) })).rejects.toThrow(
            "redirects to another address",
        );
        expect(new Set(seen.map(({ url }) => url))).toStrictEqual(new Set([URL_OF_SERVER]));
    });

    it.each(["application/json", "text/event-stream"])("fails an answer without end (%s)", async (contentType) => {
        const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024).fill(97)) });

        vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-type": contentType } }));

        const response = await mcpFetch(URL_OF_SERVER);

        await expect(response.text()).rejects.toThrow("too large");
    });

    it.each([
        ["a line feed", "\n\n"],
        ["a carriage return and a line feed", "\r\n\r\n"],
        ["a carriage return alone", "\r\r"],
        ["a carriage return, then a line feed", "\r\n\n"],
    ])("lets an event stream run past the limit of one event, each ending with %s", async (_case, end) => {
        const event = new TextEncoder().encode(`data: ${"a".repeat(1024 * 1024)}${end}`);
        const count = MAX_ANSWER_BYTES / (1024 * 1024) + 2;
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull: (controller) => {
                sent += 1;

                if (sent > count) {
                    controller.close();
                } else {
                    controller.enqueue(event);
                }
            },
        });

        vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));

        const response = await mcpFetch(URL_OF_SERVER);

        await expect(response.arrayBuffer()).resolves.toHaveProperty("byteLength", event.byteLength * count);
    });

    it("is the transport of every client the backend opens", () => {
        const root = join(import.meta.dirname, "../..");
        const without = readdirSync(root, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
            .map((entry) => join(entry.parentPath, entry.name))
            .filter((file) => {
                const source = readFileSync(file, "utf8");

                return (
                    source.split("createMCPClient(").length !== source.split("createMCPClient({ transport: mcpTransport(").length ||
                    source.split("ClientTransport(").length !== source.split("ClientTransport(url, { fetch: mcpFetch,").length
                );
            });

        expect(without).toStrictEqual([]);
    });
});
