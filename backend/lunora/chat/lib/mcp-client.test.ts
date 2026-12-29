/**
 * A tool call from an MCP App and from the model, through both real MCP clients against a real server: a call that was sent is never sent again
 * unless the server refused it with an HTTP 401, and an answer that came is never a failure. `acp/mcp-proxy.test.ts` has the coding agents' calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PAGE_TOOL, signedInServer, startMcpServer, UNUSUAL_ANSWERS } from "../../../test/mcp-server";
import { callMCPToolFromAppHttpAction } from "./mcp-apps";
import type { MCPServerConfig } from "./mcp-tools";
import { closeMCPClients, getMCPTools } from "./mcp-tools";

const state = vi.hoisted(() => {
    return { config: undefined as unknown };
});

vi.mock("../../auth/lib/helper", () => {
    return {
        getCurrentUserInternal: async () => {
            return { _id: "alice" };
        },
    };
});
vi.mock("./run-permission-cap", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./run-permission-cap")>()),
        readRequestPermissionCap: async () => {
            return { cap: "auto" };
        },
    };
});
vi.mock("../../lib/rate-limiter", () => {
    return {
        checkRateLimit: async () => {
            return { ok: true };
        },
    };
});
vi.mock("../../connectors/lib/user-mcp-servers", () => {
    return { findUserMcpServer: async () => state.config };
});

const YES_OR_NO_READ = /^(?:bots_functions:has|projects_tool_choice:has)/u;

/** Nothing is set for the caller: no chosen modes, no bots, no choice for a project. */
const context = {
    runQuery: async (ref: { __lunoraRef?: string }) => (YES_OR_NO_READ.test(ref.__lunoraRef ?? "") ? false : {}),
} as never;

const callFromApp = async (config: MCPServerConfig): Promise<unknown> => {
    state.config = config;

    const response = await callMCPToolFromAppHttpAction(
        context,
        new Request("https://backend.example.com/mcp/tool", {
            body: JSON.stringify({ arguments: {}, serverName: config.name, toolName: PAGE_TOOL.name }),
            method: "POST",
        }),
    );
    const body = (await response.json()) as { error?: string };

    if (!response.ok) {
        throw new Error(body.error);
    }

    return body;
};

const callFromModel = async (config: MCPServerConfig): Promise<unknown> => {
    const { clients, tools } = await getMCPTools([config]);

    try {
        return await tools["mcp_Pages__create_page"]?.execute?.({}, { messages: [], toolCallId: "c1" } as never);
    } finally {
        await closeMCPClients(clients);
    }
};

let server: Awaited<ReturnType<typeof startMcpServer>>;

beforeEach(async () => {
    server = await startMcpServer();
});

afterEach(async () => {
    await server.close();
});

describe.each([
    ["an MCP App", callFromApp],
    ["the model", callFromModel],
])("a tool call from %s", (_caller, call) => {
    it.each(UNUSUAL_ANSWERS)("takes an answer with %s", async (_case, result, expected) => {
        server.answer = { result };

        await expect(call(signedInServer().config)).resolves.toMatchObject(expected);
        expect(server.calls).toHaveLength(1);
    });

    it("does not send a call again because the tool's own error reads like a refused token", async () => {
        const { config, oauth } = signedInServer();

        server.answer = { error: { code: 401, message: "upstream: 401 Unauthorized, invalid_token" } };

        await expect(call(config)).rejects.toThrow("upstream: 401 Unauthorized");
        expect(server.calls).toStrictEqual(["stale"]);
        expect(oauth.refresh).not.toHaveBeenCalled();
        expect(oauth.markExpired).not.toHaveBeenCalled();
    });

    it("renews the token and sends the call once more when the server refused it with an HTTP 401", async () => {
        const { config, oauth } = signedInServer();

        server.acceptedToken = "fresh";
        server.answer = { result: { content: [{ text: "created", type: "text" }] } };

        await expect(call(config)).resolves.toMatchObject({ content: [{ text: "created", type: "text" }] });
        expect(server.calls).toStrictEqual(["fresh"]);
        expect(oauth.refresh).toHaveBeenCalledTimes(1);
    });
});
