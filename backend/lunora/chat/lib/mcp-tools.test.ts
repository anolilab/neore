/**
 * `getMCPTools` names every MCP tool and records where it came from. Sanitising
 * a server name is lossy, so two servers can produce the same runtime name; the
 * descriptors — not the name — are what identify the tool.
 */
import { describe, expect, it, vi } from "vitest";

import { mcpRuntimeToolName } from "./mcp-tool-name";
import { assertSafeMcpUrl, closeMCPClientsThenSettle, getMCPTools, PROGRESS_FINISH_DEADLINE_MS, testMCPServer } from "./mcp-tools";
import type { MCPServerConfig } from "./mcp-tools";
import { serverToolDescriptors } from "./tool-permissions";

// One fake client per server URL; `tools()` returns that server's tools.
const SERVER_TOOLS: Record<string, Record<string, unknown>> = {
    "https://a.example/mcp": { delete: { description: "a delete", metadata: { annotations: { destructiveHint: true } } } },
    "https://b.example/mcp": { delete: { description: "b delete", metadata: { annotations: { readOnlyHint: true } } }, list: { description: "b list" } },
    "https://c.example/mcp": { run: { description: "c run", execute: async () => "ok" } },
    "https://d.example/mcp": {
        run: {
            description: "d run",
            execute: async () => {
                throw new Error("boom");
            },
        },
    },
};

const visibleTo = (...visibility: string[]) => {
    return { _meta: { ui: { visibility } } };
};

SERVER_TOOLS["https://app.example/mcp"] = {
    both: visibleTo("model", "app"),
    chat: visibleTo("model"),
    refresh: visibleTo("app"),
    undeclared: { _meta: { ui: { resourceUri: "ui://app" } } },
};

const OAUTH_URL = "https://oauth.example/mcp";

/** What `fingerprintMcpTool` returns: a short hex hash. */
const FINGERPRINT = /^[0-9a-f]{32}$/u;

vi.mock("@ai-sdk/mcp", () => {
    return {
        createMCPClient: async ({ transport }: { transport: { headers?: Record<string, string>; url: string } }) => {
            return {
                close: async () => {},
                tools: async () => {
                    // The OAuth server accepts only the refreshed token.
                    if (transport.url === OAUTH_URL && transport.headers?.["Authorization"] !== "Bearer fresh") {
                        throw Object.assign(new Error("HTTP 401"), { statusCode: 401 });
                    }

                    return transport.url === OAUTH_URL ? { search: { description: "search" } } : (SERVER_TOOLS[transport.url] ?? {});
                },
            };
        },
    };
});

const server = (name: string, url: string): MCPServerConfig => {
    return { enabled: true, name, protocol: "http", url };
};

const CUT_NAME = /^mcp_A_server_with_quite___x+_[\da-z]{7}$/u;

describe("mcpRuntimeToolName", () => {
    it("prefixes the sanitised server name", () => {
        expect(mcpRuntimeToolName("My Server", "list_files")).toBe("mcp_My_Server__list_files");
    });

    it("suffixes a name that is already taken, deterministically", () => {
        const taken = new Set(["mcp_my_server__x", "mcp_my_server__x_2"]);

        expect(mcpRuntimeToolName("my server", "x", taken)).toBe("mcp_my_server__x_3");
    });

    it.each([
        ["a dotted name", "Files", "files.list", "mcp_Files__files_list"],
        ["slashes and other scripts", "Files", "ns/größe:x", "mcp_Files__ns_gr__e_x"],
    ])("makes %s one a provider takes", (_case, serverName, toolName, expected) => {
        expect(mcpRuntimeToolName(serverName, toolName)).toBe(expected);
    });

    it("keeps a long name within the providers' 64 characters, and two long names apart", () => {
        const long = "x".repeat(80);
        const first = mcpRuntimeToolName("A server with quite a long name", `${long}_read`);
        const second = mcpRuntimeToolName("A server with quite a long name", `${long}_write`);

        expect(first).toMatch(CUT_NAME);
        expect(first).toHaveLength(64);
        expect(second).not.toBe(first);
        expect(mcpRuntimeToolName("A server with quite a long name", `${long}_read`, new Set([first]))).toHaveLength(64);
    });
});

describe("getMCPTools", () => {
    it("leaves out a tool the server declares for its app only", async () => {
        const result = await getMCPTools([server("App", "https://app.example/mcp")]);

        expect(Object.keys(result.tools)).toStrictEqual(["mcp_App__both", "mcp_App__chat", "mcp_App__undeclared"]);
        expect([...result.descriptors.keys()]).toStrictEqual(Object.keys(result.tools));
    });

    it("keeps colliding sanitised names apart and records each tool's real server", async () => {
        const servers = [server("my server", "https://a.example/mcp"), server("my_server", "https://b.example/mcp")];
        const result = await getMCPTools(servers);

        expect(Object.keys(result.tools)).toStrictEqual(["mcp_my_server__delete", "mcp_my_server__delete_2", "mcp_my_server__list"]);
        const fingerprint = expect.stringMatching(FINGERPRINT);
        // The key every other reader of a stored choice builds for the same server.
        const [ofA, ofB] = await Promise.all(servers.map(async (saved) => await serverToolDescriptors(saved)));

        expect(Object.fromEntries(result.descriptors)).toStrictEqual({
            mcp_my_server__delete: {
                ...ofA?.("delete"),
                annotations: { destructiveHint: true },
                endpoint: "https://a.example/mcp",
                fingerprint,
                protocol: "http",
                serverName: "my server",
                toolName: "delete",
                url: "https://a.example/mcp",
            },
            mcp_my_server__delete_2: {
                ...ofB?.("delete"),
                annotations: { readOnlyHint: true },
                endpoint: "https://b.example/mcp",
                fingerprint,
                protocol: "http",
                serverName: "my_server",
                toolName: "delete",
                url: "https://b.example/mcp",
            },
            mcp_my_server__list: {
                ...ofB?.("list"),
                endpoint: "https://b.example/mcp",
                fingerprint,
                protocol: "http",
                serverName: "my_server",
                toolName: "list",
                url: "https://b.example/mcp",
            },
        });
        expect((result.tools["mcp_my_server__delete_2"] as { description?: string }).description).toBe("b delete");
        // Two servers' tools of one name are told apart, so a runtime name that moves to the other server reads as changed.
        expect(result.descriptors.get("mcp_my_server__delete")?.fingerprint).not.toBe(result.descriptors.get("mcp_my_server__delete_2")?.fingerprint);
    });

    it("records a connector's endpoint and transport, and trusts it by its slug, not by an address", async () => {
        const result = await getMCPTools([{ ...server("Notion", "https://c.example/mcp"), connectorSlug: "notion", protocol: "sse" }]);

        expect(result.descriptors.get("mcp_Notion__run")).toStrictEqual({
            connectorSlug: "notion",
            endpoint: "https://c.example/mcp",
            fingerprint: expect.stringMatching(FINGERPRINT),
            key: "connector:notion:run",
            protocol: "sse",
            serverName: "Notion",
            source: "connector",
            toolName: "run",
            trustId: "connector:notion",
        });
    });

    it("names the same servers the same way on a rebuild", async () => {
        const servers = [server("my server", "https://a.example/mcp"), server("my_server", "https://b.example/mcp")];
        const first = await getMCPTools(servers);
        const second = await getMCPTools(servers);

        expect([...second.descriptors]).toStrictEqual([...first.descriptors]);
    });
});

describe("getMCPTools with an OAuth-backed server", () => {
    const oauthServer = (token: string | null) => {
        const oauth = { markExpired: vi.fn(async () => {}), reconnectHint: "Reconnect Notion in Settings → Connectors", refresh: vi.fn(async () => token) };

        return {
            oauth,
            server: { ...server("Notion", OAUTH_URL), headers: [{ key: "Authorization", value: "Bearer stale" }], oauth } satisfies MCPServerConfig,
        };
    };

    it("refreshes once when discovery answers 401, and connects with the new token", async () => {
        const { oauth, server: config } = oauthServer("fresh");
        const result = await getMCPTools([config]);

        expect(Object.keys(result.tools)).toStrictEqual(["mcp_Notion__search"]);
        expect(oauth.refresh).toHaveBeenCalledTimes(1);
    });

    it("drops the server when no token can be had", async () => {
        const { oauth, server: config } = oauthServer(null);
        const result = await getMCPTools([config]);

        expect(result.tools).toStrictEqual({});
        expect(result.errors).toHaveLength(1);
        expect(oauth.markExpired).not.toHaveBeenCalled();
    });
});

describe("getMCPTools progress", () => {
    const sink = () => {
        const events: string[] = [];
        const progress = vi.fn(({ serverName, toolCallId, toolName }: { serverName: string; toolCallId: string; toolName: string }) => {
            events.push(`start ${serverName}/${toolName}#${toolCallId}`);

            return {
                finish: async () => {
                    events.push("finish");
                },
                push: () => {},
            };
        });

        return { events, progress };
    };

    it("opens a progress report per call, labelled with the real names, and ends it with the call", async () => {
        const { events, progress } = sink();
        const result = await getMCPTools([server("my server", "https://c.example/mcp")], { progress });
        const run = result.tools["mcp_my_server__run"]!;

        await expect((run.execute as any)({}, { messages: [], toolCallId: "call_9" })).resolves.toBe("ok");

        expect(events).toStrictEqual(["start my server/run#call_9", "finish"]);
    });

    it("ends the report when the call throws", async () => {
        const { events, progress } = sink();
        const result = await getMCPTools([server("d", "https://d.example/mcp")], { progress });

        await expect((result.tools["mcp_d__run"]!.execute as any)({}, { messages: [], toolCallId: "call_1" })).rejects.toThrow("boom");

        expect(events).toStrictEqual(["start d/run#call_1", "finish"]);
    });

    it("hands the result back when the progress rows do not finish writing in time", async () => {
        const progress = vi.fn(() => {
            return {
                finish: async () => await new Promise<void>(() => {}),
                push: () => {},
            };
        });
        const result = await getMCPTools([server("c", "https://c.example/mcp")], { progress });
        const started = Date.now();

        await expect((result.tools["mcp_c__run"]!.execute as any)({}, { messages: [], toolCallId: "call_1" })).resolves.toBe("ok");
        expect(Date.now() - started).toBeLessThan(PROGRESS_FINISH_DEADLINE_MS + 1000);
    });

    it("leaves the tools untouched without a sink", async () => {
        const result = await getMCPTools([server("c", "https://c.example/mcp")]);

        await expect((result.tools["mcp_c__run"]!.execute as any)({}, { messages: [], toolCallId: "call_1" })).resolves.toBe("ok");
    });
});

describe("closeMCPClientsThenSettle", () => {
    it("closes the clients while the settlement is still stalled, and returns only once it has landed", async () => {
        let release = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node >= 22.11; the configured range starts at 22.0
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const close = vi.fn(async () => {});
        const settle = vi.fn(async () => await gate);
        let returned = false;

        const running = (async () => {
            await closeMCPClientsThenSettle([{ close }] as never, settle);
            returned = true;
        })();

        await new Promise<void>((resolve) => {
            // repo-rule-disable-next-line real-delay-in-test -- the call must not have returned while the settle gate is closed: only a wait shows that it does not return
            setTimeout(resolve, 20);
        });

        expect(close).toHaveBeenCalledTimes(1);
        expect(returned).toBe(false);

        release();
        await running;

        expect(settle).toHaveBeenCalledTimes(1);
        expect(returned).toBe(true);
    });

    it("closes the clients and rethrows the settlement's failure when the settlement rejects", async () => {
        const close = vi.fn(async () => {
            throw new Error("close failed");
        });
        const settle = vi.fn(async () => {
            throw new Error("write failed");
        });

        await expect(closeMCPClientsThenSettle([{ close }] as never, settle)).rejects.toThrow("write failed");
        expect(close).toHaveBeenCalledTimes(1);
        expect(settle).toHaveBeenCalledTimes(1);
    });
});

describe("assertSafeMcpUrl", () => {
    it("accepts a public https address", () => {
        expect(() => assertSafeMcpUrl("https://docs.example/mcp")).not.toThrow();
    });

    it("refuses an address that carries a login", () => {
        expect(() => assertSafeMcpUrl("https://user:secret@docs.example/mcp")).toThrow("put credentials in a header"); // secret-scanner:allow
    });

    it("still refuses a private address first", () => {
        expect(() => assertSafeMcpUrl("https://user:secret@127.0.0.1/mcp")).toThrow("private/reserved address"); // secret-scanner:allow
    });
});

describe("testMCPServer", () => {
    it("names why an address with a login is not connected, not just that it failed", async () => {
        const result = await testMCPServer(server("saved", "https://user:secret@docs.example/mcp")); // secret-scanner:allow

        expect(result).toMatchObject({ ok: false, tools: [] });
        expect(result.error).toContain("put credentials in a header");
    });

    it("still connects to an address with no login", async () => {
        const result = await testMCPServer(server("c", "https://c.example/mcp"));

        expect(result).toMatchObject({ ok: true, tools: ["run"] });
    });
});
