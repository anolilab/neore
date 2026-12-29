/**
 * The MCP Apps proxy (`/mcp/resource`, `/mcp/tool`) for OAuth-backed servers —
 * connectors and signed-in user servers. The browser names a server; the grant's
 * token is attached server-side and never appears in a response. A 401 gets one
 * refreshed token, and an iframe's tool call runs under the same permission the
 * model's would: `off` stays off, and `ask` is refused, since no one is there
 * to approve it.
 */
/* eslint-disable max-classes-per-file -- the two SDK classes the proxy imports, mocked side by side */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { APP_HIDDEN_TEXT_REFUSAL, callMCPToolFromAppHttpAction, readMCPResourceHttpAction } from "./mcp-apps";
import type { MCPServerConfig } from "./mcp-tools";
import { serverToolDescriptors } from "./tool-permissions";

const state = vi.hoisted(() => {
    return {
        acceptedToken: "fresh",
        access: [] as { connectorSlug: string; level: string }[],
        accessFails: false,
        /** Whether one of the caller's bots has a tool selection (`bots_functions:hasBotWithToolSelection`); `"fail"` throws. */
        botWithSelection: false as "fail" | boolean,
        cap: "auto" as "auto" | "ask" | "off",
        /** The organization's ceiling on a chat's mode (`getThreadModeCeilingQuery`); `"fail"` throws. */
        ceiling: null as "auto" | "fail" | "supervised" | null,
        /** How many times the ceiling was read. */
        ceilingReads: 0,
        config: null as MCPServerConfig | null,
        connects: 0,
        crossed: [] as string[],
        /** The caller's connected apps (`connectors_store:listConnectorGrants`). */
        grants: [{ name: "Notion", slug: "notion" }] as { name: string; slug: string }[],
        /** The `keep` the proxy passed when it resolved the server, so a server left out is given no token. */
        lastKeep: undefined as
            | { connector?: (slug: string) => boolean; server?: (server: { name: string; url: string }, shared: ReadonlySet<string>) => boolean }
            | undefined,
        /** How many times the proxy resolved the server (and so read or renewed its token). */
        lookups: 0,
        overrides: {} as Record<string, string>,
        /** The caller's own choice per project (`projects_tool_choice:getProjectToolKeys`): absent = none; `"fail"` throws. */
        projectChoices: {} as Record<string, "fail" | string[]>,
        /** The organization the caller's session is in; none is the personal space. */
        requestOrganizationId: null as string | null,
        /** The caller's saved servers by name and address (`projects_tool_choice:getSavedServerList`); `"fail"` throws. */
        savedList: [] as "fail" | { name: string; url: string }[],
        /** The caller's own saved servers (`bots_functions:getSavedMcpServerUrls`); `"fail"` throws. */
        savedServers: [] as "fail" | { name: string; url: string }[],
        seenTokens: [] as string[],
        shard: "alice",
        thread: { allowed: true, mode: null, organizationId: null } as {
            allowed: boolean;
            connectorAccess?: { connectorSlug: string; level: string }[];
            /** The servers the owner turned off for the chat, read with the thread. */
            disabledServers?: string[];
            mode: string | null;
            organizationId?: string | null;
            /** The project the chat is in, read with the thread. */
            projectId?: string | null;
            /** The selection of the chat's bot and the bot's owner, read with the thread on its own shard. */
            toolSelection?: { ownerId: string; ownerServerKeys: string[]; selection: { allow?: string[]; exclude: string[] } } | null;
        },
        /** The cap of the organization the chat is filed in (its policy); read only for a chat that names one. */
        threadCap: "auto" as "auto" | "ask" | "off",
        /** Makes the thread read (and so the list of servers turned off, which it carries) throw. */
        threadFails: false,
        unresolved: undefined as "session" | "unavailable" | undefined,
    };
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
            return {
                cap: state.cap,
                ...(state.requestOrganizationId && { organizationId: state.requestOrganizationId }),
                ...(state.unresolved && { unresolved: state.unresolved }),
            };
        },
    };
});

vi.mock("../../lib/thread-shard", () => {
    return { threadShardFor: async () => state.shard };
});

vi.mock("../../lib/cross-shard", () => {
    return {
        callOnShard: async (_ref: unknown, _args: unknown, options: { shardKey: string }) => {
            state.crossed.push(options.shardKey);

            return { connectorAccess: [], disabledServers: [], organizationId: null, ...state.thread };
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
    return {
        findUserMcpServer: async (_ctx: unknown, userId: string, name: string, keep?: typeof state.lastKeep) => {
            state.lastKeep = keep;
            state.lookups += 1;

            return userId === "alice" && state.config?.name === name ? state.config : null;
        },
        findUserMcpServerIdentity: async (_ctx: unknown, userId: string, name: string) =>
            userId === "alice" && state.config?.name === name ? state.config : null,
    };
});

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => {
    return {
        StreamableHTTPClientTransport: class {
            readonly headers: Record<string, string>;

            constructor(_url: URL, options?: { requestInit?: { headers?: Record<string, string> } }) {
                this.headers = options?.requestInit?.headers ?? {};
            }
        },
    };
});

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => {
    return {
        Client: class {
            private token = "";

            async close() {}

            async connect(transport: { headers: Record<string, string> }) {
                state.connects += 1;
                this.token = (transport.headers["Authorization"] ?? "").replace("Bearer ", "");
                state.seenTokens.push(this.token);
            }

            async listTools() {
                this.check();

                return {
                    tools: [
                        { annotations: { readOnlyHint: true }, inputSchema: { type: "object" }, name: "search" },
                        { inputSchema: { type: "object" }, name: "create_page" },
                        { inputSchema: { type: "object" }, name: "send_email" },
                        { _meta: { ui: { visibility: ["model"] } }, annotations: { readOnlyHint: true }, inputSchema: { type: "object" }, name: "chat_only" },
                    ],
                };
            }

            async readResource({ uri }: { uri: string }) {
                this.check();

                return { contents: [{ mimeType: "text/html", text: "<p>app</p>", uri }] };
            }

            /** A `tools/call`, the one request the proxy makes itself. */
            async request({ params }: { params: { name: string } }) {
                this.check();

                return { content: [{ text: `called ${params.name}`, type: "text" }] };
            }

            private check() {
                if (this.token !== state.acceptedToken) {
                    throw Object.assign(new Error("HTTP 401"), { statusCode: 401 });
                }
            }
        },
    };
});

// No session: the caller is in the personal space, which the proxy caps at auto.
const context = {
    auth: { getIdentity: async () => null },
    runQuery: async (ref: { __lunoraRef?: string }, args?: { connectorSlug?: string; projectId?: string }) => {
        if (ref.__lunoraRef === "chat_tool_permissions:getThreadPermissionModeForApp") {
            if (state.threadFails) {
                throw new Error("thread unavailable");
            }

            return { connectorAccess: [], disabledServers: [], ...state.thread };
        }

        if (ref.__lunoraRef === "auth_organization_policy:getPermissionCapQuery") {
            return state.threadCap;
        }

        if (ref.__lunoraRef === "auth_organization_policy:getThreadModeCeilingQuery") {
            state.ceilingReads += 1;

            if (state.ceiling === "fail") {
                throw new Error("policy unavailable");
            }

            return state.ceiling;
        }

        if (ref.__lunoraRef === "bots_functions:getSavedMcpServerUrls") {
            if (state.savedServers === "fail") {
                throw new Error("preferences unavailable");
            }

            return state.savedServers.map((server) => server.url);
        }

        if (ref.__lunoraRef === "projects_tool_choice:getProjectToolKeys") {
            const found = state.projectChoices[(args as { projectId?: string } | undefined)?.projectId ?? ""];

            if (found === "fail") {
                throw new Error("settings unavailable");
            }

            return found ?? null;
        }

        if (ref.__lunoraRef === "projects_tool_choice:getSavedServerList") {
            if (state.savedList === "fail") {
                throw new Error("preferences unavailable");
            }

            return state.savedList;
        }

        if (ref.__lunoraRef === "connectors_store:listConnectorGrants") {
            return state.grants;
        }

        if (ref.__lunoraRef === "projects_tool_choice:hasProjectToolChoice") {
            return Object.keys(state.projectChoices).length > 0;
        }

        if (ref.__lunoraRef === "bots_functions:hasBotWithToolSelection") {
            if (state.botWithSelection === "fail") {
                throw new Error("bots unavailable");
            }

            return state.botWithSelection;
        }

        if (ref.__lunoraRef === "connectors_access:listUserConnectorAccessForSlug") {
            if (state.accessFails) {
                throw new Error("access unavailable");
            }

            return state.access
                .filter((row) => row.connectorSlug === args?.connectorSlug)
                .map((row) => {
                    return { level: row.level };
                });
        }

        return state.overrides;
    },
} as never;

const post = (body: unknown) =>
    new Request("https://backend.example.com/mcp/x", { body: JSON.stringify({ threadId: "thread-1", ...(body as object) }), method: "POST" });

// A call that names no thread: `post` always adds one, so these are sent bare.
const bare = (toolName: string) =>
    new Request("https://backend.example.com/mcp/tool", {
        body: JSON.stringify({ arguments: {}, serverName: "Notion", toolName }),
        method: "POST",
    });

const oauthConfig = (refreshTo: string | null) => {
    const oauth = { markExpired: vi.fn(async () => {}), reconnectHint: "Reconnect Notion in Settings → Connectors", refresh: vi.fn(async () => refreshTo) };

    state.config = {
        connectorSlug: "notion",
        enabled: true,
        headers: [{ key: "Authorization", value: "Bearer stale" }],
        name: "Notion",
        oauth,
        protocol: "http",
        url: "https://mcp.notion.com/mcp",
    };

    return oauth;
};

beforeEach(() => {
    state.acceptedToken = "fresh";
    state.cap = "auto";
    state.ceiling = null;
    state.ceilingReads = 0;
    state.requestOrganizationId = null;
    state.unresolved = undefined;
    state.config = null;
    state.connects = 0;
    state.crossed = [];
    state.overrides = {};
    state.shard = "alice";
    state.thread = { allowed: true, mode: null, organizationId: null };
    state.threadCap = "auto";
    state.seenTokens = [];
    state.access = [];
    state.accessFails = false;
    state.botWithSelection = false;
    state.savedServers = [];
    state.projectChoices = {};
    state.savedList = [];
    state.lastKeep = undefined;
    state.lookups = 0;
    state.threadFails = false;
    state.grants = [{ name: "Notion", slug: "notion" }];
});

/** The status of a call that names no chat. */
const bareStatus = async (): Promise<number> => {
    const { status } = await callMCPToolFromAppHttpAction(context, bare("search"));

    return status;
};

/** The status the proxy answered a request with. */
const proxyStatus = async (request: Request): Promise<number> => {
    const response = await callMCPToolFromAppHttpAction(context, request);

    return response.status;
};

describe("MCP Apps proxy with an OAuth grant", () => {
    it("reads a ui:// resource with the grant's token, refreshed once on 401, without returning it", async () => {
        const oauth = oauthConfig("fresh");
        const response = await readMCPResourceHttpAction(context, post({ serverName: "Notion", uri: "ui://notion/page" }));
        const text = await response.text();

        expect(response.status).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ contents: [{ uri: "ui://notion/page" }] });
        expect(state.seenTokens).toStrictEqual(["stale", "fresh"]);
        expect(oauth.refresh).toHaveBeenCalledTimes(1);
        expect(text).not.toContain("fresh");
        expect(text).not.toContain("stale");
    });

    it("answers with the reconnect hint and marks the grant expired when the new token is refused too", async () => {
        state.acceptedToken = "never";

        const oauth = oauthConfig("fresh");
        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(502);
        await expect(response.json()).resolves.toStrictEqual({ error: "Reconnect Notion in Settings → Connectors" });
        expect(oauth.markExpired).toHaveBeenCalledTimes(1);
    });

    it("refuses a tool the user switched off, keyed by the connector", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "off" };

        const refused = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));
        const allowed = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(refused.status).toBe(403);
        expect(allowed.status).toBe(200);
    });

    it("refuses a tool that would need approval, since an iframe has no one to ask", async () => {
        oauthConfig("fresh");

        // Unannotated: the default is `ask`.
        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("needs your approval") });
    });

    it("says the organization's policy limits a tool its cap lowered, since changing the member's own setting would not help", async () => {
        oauthConfig("fresh");
        state.cap = "ask";
        state.overrides = { "connector:notion:create_page": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("organization's tool policy") });
    });

    it("names the organization's policy, not the member's setting, for a tool already at ask under an ask cap", async () => {
        oauthConfig("fresh");
        state.cap = "ask";

        // Unannotated, so the member's own mode is the default `ask`; setting it to "Allow" would be held at `ask` by the cap.
        const unannotated = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        state.overrides = { "connector:notion:create_page": "ask" };

        const overridden = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        for (const response of [unannotated, overridden]) {
            expect(response.status).toBe(403);
            await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("organization's tool policy") });
        }
    });

    it("still names the member's own setting for a tool they switched off under an ask cap", async () => {
        oauthConfig("fresh");
        state.cap = "ask";
        state.overrides = { "connector:notion:create_page": "off" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("turned off in your tool permissions") });
    });

    it("refuses every call under an off cap without contacting the server or refreshing its token", async () => {
        const oauth = oauthConfig("fresh");

        state.cap = "off";

        // No override: without the early refusal this call would connect to read the tool's annotations.
        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("organization's tool policy") });
        expect(state.connects).toBe(0);
        expect(oauth.refresh).not.toHaveBeenCalled();
    });

    it("refuses every call under an ask cap without contacting the server or refreshing its token", async () => {
        const oauth = oauthConfig("fresh");

        state.cap = "ask";

        // A read-only tool with no override would reach `auto` without the cap, so without the early refusal this call
        // would connect to read its annotations.
        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("organization's tool policy") });
        expect(state.connects).toBe(0);
        expect(oauth.refresh).not.toHaveBeenCalled();
    });

    it("asks the caller to sign in again when their session cannot be confirmed, not blaming an organization's policy", async () => {
        const oauth = oauthConfig("fresh");

        state.cap = "ask";
        state.unresolved = "session";

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));
        const { error } = (await response.json()) as { error: string };

        expect(response.status).toBe(403);
        expect(error).toContain("Sign in again");
        expect(error).not.toContain("organization");
        expect(state.connects).toBe(0);
        expect(oauth.refresh).not.toHaveBeenCalled();
    });

    it("asks the caller to retry when their tool permissions could not be read", async () => {
        oauthConfig("fresh");
        state.cap = "ask";
        state.unresolved = "unavailable";

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));
        const { error } = (await response.json()) as { error: string };

        expect(response.status).toBe(403);
        expect(error).toContain("Try again in a moment");
        expect(error).not.toContain("organization");
    });

    it("answers not found for an unknown server under a cap, as it does without one", async () => {
        oauthConfig("fresh");
        state.cap = "ask";

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Elsewhere", toolName: "search" }));

        expect(response.status).toBe(404);
    });

    it("refuses a tool the user set to ask before connecting, and runs one they allowed", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "auto", "connector:notion:search": "ask" };

        const asked = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(asked.status).toBe(403);
        expect(state.connects).toBe(0);

        const allowed = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(allowed.status).toBe(200);
        await expect(allowed.json()).resolves.toMatchObject({ content: [{ text: "called create_page" }] });
    });

    it("refuses an allowed tool's call whose arguments hide text before connecting, and runs the same call without them", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "auto" };

        const hidden = await callMCPToolFromAppHttpAction(
            context,
            post({ arguments: { title: "Plan\u{202E}txt" }, serverName: "Notion", toolName: "create_page" }),
        );

        expect(hidden.status).toBe(403);
        await expect(hidden.json()).resolves.toStrictEqual({ error: APP_HIDDEN_TEXT_REFUSAL });
        expect(state.connects).toBe(0);

        const plain = await callMCPToolFromAppHttpAction(context, post({ arguments: { title: "Plan" }, serverName: "Notion", toolName: "create_page" }));

        expect(plain.status).toBe(200);
    });

    it("runs a call whose text holds only what the card shows and warns for, and refuses one nested too deep to read before connecting", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "auto" };

        const softHyphen = await callMCPToolFromAppHttpAction(
            context,
            post({ arguments: { title: "Be\u{AD}richt" }, serverName: "Notion", toolName: "create_page" }),
        );

        expect(softHyphen.status).toBe(200);

        const before = state.connects;
        // Written by hand: the body is deeper than a recursive stringify or reader could follow.
        const levels = 100_000;
        const deep = new Request("https://backend.example.com/mcp/x", {
            body: `{"threadId":"thread-1","serverName":"Notion","toolName":"create_page","arguments":{"title":${"[".repeat(levels)}${"]".repeat(levels)}}}`,
            method: "POST",
        });
        const refused = await callMCPToolFromAppHttpAction(context, deep);

        expect(refused.status).toBe(403);
        await expect(refused.json()).resolves.toStrictEqual({ error: APP_HIDDEN_TEXT_REFUSAL });
        expect(state.connects).toBe(before);
    });

    it("keys a user's own server by its name and address, not a connector slug", async () => {
        oauthConfig("fresh");

        const config = state.config!;

        delete config.connectorSlug;

        const statusFor = async (url: string): Promise<number> => {
            state.overrides = { [(await serverToolDescriptors({ name: "Notion", url }))("create_page").key]: "auto" };

            const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

            return response.status;
        };

        expect(await statusFor(config.url)).toBe(200);
        expect(await statusFor("https://before.example/mcp")).toBe(403);
    });

    it("refuses a tool the server declares for the model only, also one that is always allowed", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:chat_only": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "chat_only" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("does not offer") });
    });

    it("refuses a tool its server does not list, also one that is always allowed", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:ghost": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "ghost" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("does not offer") });
    });

    it("reads a shared thread's mode on its owner's shard and keeps the caller's server", async () => {
        oauthConfig("fresh");
        state.shard = "owner";
        state.overrides = { "connector:notion:search": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(200);
        expect(state.crossed).toStrictEqual(["owner"]);
    });

    it("refuses a collaborator the owner's shard does not admit", async () => {
        oauthConfig("fresh");
        state.shard = "owner";
        state.thread = { allowed: false, mode: null, organizationId: null };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
    });

    it("does not dial a server whose address carries a login, and does not echo it", async () => {
        const url = "https://user:secret@docs.example/mcp"; // secret-scanner:allow

        state.config = { enabled: true, name: "Docs", protocol: "http", url };

        const response = await readMCPResourceHttpAction(context, post({ serverName: "Docs", uri: "ui://x" }));
        const text = await response.text();

        expect(response.status).toBe(502);
        expect(text).toContain("put credentials in a header");
        expect(text).not.toContain("secret");
        expect(state.seenTokens).toStrictEqual([]);
    });

    it("finds only the caller's own servers", async () => {
        oauthConfig("fresh");

        const response = await readMCPResourceHttpAction(context, post({ serverName: "Someone else's", uri: "ui://x" }));

        expect(response.status).toBe(404);
    });

    it("runs a call that names no thread under the defaults, so one that would ask is refused, not rejected", async () => {
        // A client built before the thread was sent must keep working: the call is not turned away, and a tool that needs an answer
        // from a person (supervised asks for it) is refused without reaching the server.
        oauthConfig("fresh");

        const response = await callMCPToolFromAppHttpAction(
            context,
            new Request("https://backend.example.com/mcp/tool", {
                body: JSON.stringify({ arguments: {}, serverName: "Notion", toolName: "create_page" }),
                method: "POST",
            }),
        );

        expect(response.status).not.toBe(400);
        expect(JSON.stringify(await response.json())).toContain("needs your approval");
    });

    it("caps a call by the organization of the chat it is shown in, even when the caller's own space would allow it", async () => {
        const oauth = oauthConfig("fresh");

        // The caller has switched to the personal space (`auto`), but the chat is filed in an organization capped at `ask`.
        state.thread = { allowed: true, mode: null, organizationId: "org-thread" };
        state.threadCap = "ask";
        state.overrides = { "connector:notion:search": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("organization's tool policy") });
        expect(state.connects).toBe(0);
        expect(oauth.refresh).not.toHaveBeenCalled();
    });

    it("keeps the session's cap when it is the stricter one, for a chat in the personal space", async () => {
        oauthConfig("fresh");
        state.cap = "ask";
        state.overrides = { "connector:notion:search": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        expect(state.connects).toBe(0);
    });

    it("runs a read-only tool that names no thread, as the default does, and still refuses one that would ask", async () => {
        // The older clients: a call with no thread must not lose the read-only tools they always ran.
        oauthConfig("fresh");

        const readOnly = await callMCPToolFromAppHttpAction(context, bare("search"));
        const asks = await callMCPToolFromAppHttpAction(context, bare("create_page"));

        expect(readOnly.status).toBe(200);
        expect(asks.status).toBe(403);
    });

    it("lets an owner's app call through, reading the thread on the caller's own shard without crossing to another", async () => {
        // The route runs on the caller's shard (`onCallerShard`), which is the owner's shard for the owner's own thread: no cross-shard call.
        oauthConfig("fresh");
        state.shard = "alice";
        state.thread = { allowed: true, mode: "auto", organizationId: null };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(200);
        expect(state.crossed).toEqual([]);
    });

    it("refuses a thread the caller cannot reach", async () => {
        oauthConfig("fresh");
        state.thread = { allowed: false, mode: null, organizationId: null };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
    });

    it("applies a supervised thread's mode: a server's read-only hint no longer runs unasked, a tool the user allowed still does", async () => {
        oauthConfig("fresh");
        state.thread = { allowed: true, mode: "supervised", organizationId: null };
        state.overrides = { "connector:notion:create_page": "auto" };

        const lookup = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));
        const allowed = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(lookup.status).toBe(403);
        expect(allowed.status).toBe(200);
    });

    describe("the organization's ceiling on a chat's mode", () => {
        it("holds a call that names no chat to supervised in an organization whose ceiling is supervised: a read-only hint asks, so it is refused", async () => {
            oauthConfig("fresh");
            state.requestOrganizationId = "org-1";
            state.ceiling = "supervised";

            const response = await callMCPToolFromAppHttpAction(context, bare("search"));

            expect(response.status).toBe(403);
            expect(JSON.stringify(await response.json())).toContain("needs your approval");
        });

        it("runs the same call when the organization sets no ceiling, and when its ceiling is auto", async () => {
            oauthConfig("fresh");
            state.requestOrganizationId = "org-1";

            expect(await proxyStatus(bare("search"))).toBe(200);

            state.ceiling = "auto";

            expect(await proxyStatus(bare("search"))).toBe(200);
        });

        it("holds a chat with no stored mode to the session's ceiling too, as the cap is held", async () => {
            oauthConfig("fresh");
            state.requestOrganizationId = "org-1";
            state.ceiling = "supervised";

            expect(await proxyStatus(post({ arguments: {}, serverName: "Notion", toolName: "search" }))).toBe(403);
        });

        it("fails closed: a ceiling that cannot be read is supervised", async () => {
            oauthConfig("fresh");
            state.requestOrganizationId = "org-1";
            state.ceiling = "fail";

            expect(await proxyStatus(bare("search"))).toBe(403);
        });

        it("reads nothing for the personal space", async () => {
            oauthConfig("fresh");
            state.ceiling = "supervised";

            expect(await proxyStatus(bare("search"))).toBe(200);
            expect(state.ceilingReads).toBe(0);
        });

        it("reads no ceiling for a call an ask cap refuses before the server is reached", async () => {
            oauthConfig("fresh");
            state.requestOrganizationId = "org-1";
            state.cap = "ask";

            expect(await proxyStatus(bare("search"))).toBe(403);
            expect(state.ceilingReads).toBe(0);
        });
    });

    it("refuses every call on a connection the teammate set to none, even a tool the user allowed, before connecting", async () => {
        oauthConfig("fresh");
        state.thread = { allowed: true, connectorAccess: [{ connectorSlug: "notion", level: "none" }], mode: null };
        state.overrides = { "connector:notion:search": "auto" };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        expect(state.connects).toBe(0);
    });

    it("runs an app's call only for a tool the chat's bot keeps, by the connector's key, before connecting", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "auto" };
        state.thread = {
            allowed: true,
            mode: null,
            organizationId: null,
            toolSelection: { ownerId: "alice", ownerServerKeys: [], selection: { allow: ["connector=notion:*"], exclude: ["connector=notion:create_page"] } },
        };

        const kept = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));
        const connectsBefore = state.connects;
        const excluded = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(kept.status).toBe(200);
        expect(excluded.status).toBe(403);
        expect(state.connects).toBe(connectsBefore);
    });

    describe("the person's own choice of servers for the chat's project", () => {
        const call = async (extra: object = {}) =>
            await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search", ...extra }));
        const callStatus = async (): Promise<number> => {
            const { status } = await call();

            return status;
        };

        beforeEach(() => {
            oauthConfig("fresh");
            state.thread = { allowed: true, mode: null, organizationId: null, projectId: "project-1" };
        });

        it("runs a call when the project has no choice or lists the server, and none when the chat has no project", async () => {
            expect(await callStatus()).toBe(200);

            state.projectChoices = { "project-1": ["connector=notion"] };
            expect(await callStatus()).toBe(200);

            state.thread = { allowed: true, mode: null, organizationId: null, projectId: null };
            state.projectChoices = { "project-1": [] };
            expect(await callStatus()).toBe(200);
        });

        it("refuses a call to a server the choice leaves out, before its token is read or the server contacted", async () => {
            state.projectChoices = { "project-1": ["mcp=https%3A%2F%2Fdocs.example%2Fmcp"] };

            const response = await call();

            expect(response.status).toBe(403);
            expect(state.connects).toBe(0);
        });

        it("refuses every server under an empty list", async () => {
            state.projectChoices = { "project-1": [] };

            expect(await callStatus()).toBe(403);
            expect(state.connects).toBe(0);
        });

        it("refuses, as unavailable, when the choice cannot be read", async () => {
            state.projectChoices = { "project-1": "fail" };

            const response = await call();

            expect(response.status).toBe(503);
            expect(state.connects).toBe(0);
        });

        it("sets up only what the choice keeps: a server left out gets no token read or renewed", async () => {
            state.projectChoices = { "project-1": ["connector=notion"] };
            state.savedList = [{ name: "Docs", url: "https://docs.example/mcp" }];

            expect(await callStatus()).toBe(200);
            expect(state.lastKeep?.connector?.("notion")).toBe(true);
            expect(state.lastKeep?.connector?.("slack")).toBe(false);
            expect(state.lastKeep?.server?.({ name: "Docs", url: "https://docs.example/mcp" }, new Set())).toBe(false);
            // The set the lookup passes in is the one that counts: a listed server whose address that list shares is refused.
            expect(state.lastKeep?.server?.({ name: "Docs", url: "https://docs.example/mcp" }, new Set(["mcp=https%3A%2F%2Fdocs.example%2Fmcp"]))).toBe(false);
        });

        it("refuses a call to a saved server the choice leaves out, and to one whose address another saved server shares", async () => {
            const shared = "https://docs.example/mcp";

            state.savedList = [
                { name: "Docs", url: shared },
                { name: "Docs copy", url: shared },
                { name: "Mail", url: "https://mail.example/mcp" },
            ];
            state.projectChoices = { "project-1": ["mcp=https%3A%2F%2Fdocs.example%2Fmcp"] };

            for (const serverName of ["Docs", "Docs copy", "Mail"]) {
                const { status } = await call({ serverName });

                expect(status).toBe(403);
            }

            expect(state.connects).toBe(0);
        });

        it("refuses, as unavailable, when the saved servers cannot be read: a failed read never counts a server as kept", async () => {
            state.projectChoices = { "project-1": ["connector=notion"] };
            state.savedList = "fail";

            const response = await call();

            expect(response.status).toBe(503);
            expect(state.connects).toBe(0);
        });

        it("refuses a call that names no chat when the person keeps any choice, and runs it when they keep none", async () => {
            state.projectChoices = { "project-1": ["connector=notion"] };
            expect(await bareStatus()).toBe(403);

            state.projectChoices = {};
            expect(await bareStatus()).toBe(200);
        });
    });

    describe("the servers turned off for the chat", () => {
        const statusOf = async (extra: object = {}): Promise<number> => {
            const { status } = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search", ...extra }));

            return status;
        };

        beforeEach(() => {
            oauthConfig("fresh");
        });

        it("refuses a connected app the owner turned off, before its token is read or the server contacted", async () => {
            state.thread = { allowed: true, disabledServers: ["connector:notion"], mode: null, organizationId: null };

            expect(await statusOf()).toBe(403);
            expect(state.lookups).toBe(0);
            expect(state.connects).toBe(0);
            expect(state.config?.oauth?.refresh).not.toHaveBeenCalled();
        });

        it("still runs another server and a chat with nothing turned off", async () => {
            state.thread = { allowed: true, disabledServers: ["connector:slack", "server:Notion"], mode: null, organizationId: null };
            expect(await statusOf()).toBe(200);
            expect(state.lastKeep?.connector?.("slack")).toBe(false);
            expect(state.lastKeep?.connector?.("notion")).toBe(true);

            state.thread = { allowed: true, disabledServers: [], mode: null, organizationId: null };
            expect(await statusOf()).toBe(200);
        });

        it("refuses a saved server by its name, and a connected app by its slug, never the one by the other's entry", async () => {
            state.savedList = [{ name: "Docs", url: "https://docs.example/mcp" }];
            state.thread = { allowed: true, disabledServers: ["server:Docs"], mode: null, organizationId: null };

            expect(await statusOf({ serverName: "Docs" })).toBe(403);
            expect(state.lookups).toBe(0);

            // An entry for an app does not switch off a saved server of that name.
            state.thread = { allowed: true, disabledServers: ["connector:docs"], mode: null, organizationId: null };
            state.config = { ...(state.config as object), name: "Docs" } as typeof state.config;
            expect(await statusOf({ serverName: "Docs" })).toBe(200);

            // An entry for a saved server does not switch off a connected app of that name.
            state.savedList = [];
            state.grants = [{ name: "Docs", slug: "docs" }];
            state.thread = { allowed: true, disabledServers: ["server:Docs"], mode: null, organizationId: null };
            expect(await statusOf({ serverName: "Docs" })).toBe(200);

            state.thread = { allowed: true, disabledServers: ["connector:docs"], mode: null, organizationId: null };
            expect(await statusOf({ serverName: "Docs" })).toBe(403);
        });

        it("is held with the project's choice: either one leaves a server out", async () => {
            state.projectChoices = { "project-1": ["connector=notion"] };
            state.thread = { allowed: true, disabledServers: ["connector:notion"], mode: null, organizationId: null, projectId: "project-1" };

            expect(await statusOf()).toBe(403);
            expect(state.lookups).toBe(0);

            state.thread = { allowed: true, disabledServers: ["connector:slack"], mode: null, organizationId: null, projectId: "project-1" };
            expect(await statusOf()).toBe(200);
            expect(state.lastKeep?.connector?.("notion")).toBe(true);
            expect(state.lastKeep?.connector?.("slack")).toBe(false);
            expect(state.lastKeep?.connector?.("other")).toBe(false);
        });

        it("refuses, as unavailable, when the saved servers cannot be read: a failed read never counts a server as kept", async () => {
            state.thread = { allowed: true, disabledServers: ["connector:slack"], mode: null, organizationId: null };
            state.savedList = "fail";

            expect(await statusOf()).toBe(503);
            expect(state.lookups).toBe(0);
            expect(state.connects).toBe(0);
        });

        it("denies the chat when the thread read, which carries the list, fails", async () => {
            state.threadFails = true;

            expect(await statusOf()).toBe(403);
            expect(state.lookups).toBe(0);
        });

        it("leaves a call that names no chat as it was", async () => {
            state.thread = { allowed: true, disabledServers: ["connector:notion"], mode: null, organizationId: null };

            expect(await bareStatus()).toBe(200);
        });
    });

    it("holds a collaborator's app call in the owner's bot chat to the bot's selection, read on the owner's shard", async () => {
        oauthConfig("fresh");
        state.overrides = { "connector:notion:create_page": "auto" };
        state.shard = "bob";
        state.thread = {
            allowed: true,
            mode: null,
            organizationId: null,
            toolSelection: { ownerId: "bob", ownerServerKeys: [], selection: { exclude: ["connector=notion:create_page"] } },
        };

        const excluded = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(excluded.status).toBe(403);
        expect(state.crossed).toStrictEqual(["bob"]);
    });

    it("strips a user server's tools for an owner's edited exclusion in the owner's call, and in a collaborator's only for a server the owner also saved", async () => {
        const url = "https://docs.example/mcp";
        const statusOf = async (toolName: string): Promise<number> => {
            const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Docs", toolName }));

            return response.status;
        };

        state.config = { enabled: true, headers: [{ key: "Authorization", value: "Bearer fresh" }], name: "Docs", protocol: "http", url };
        state.overrides = { [(await serverToolDescriptors({ name: "Docs", url }))("search").key]: "auto" };
        state.savedServers = [{ name: "Docs", url }];

        const edited = { exclude: ["mcp=https%3A%2F%2Fdocs.example%2Fold:*"] };

        // The bot is someone else's: its owner's edited address says nothing about the caller's own server.
        state.thread = { allowed: true, mode: null, organizationId: null, toolSelection: { ownerId: "bob", ownerServerKeys: [], selection: edited } };

        expect(await statusOf("search")).toBe(200);

        // The owner saved the caller's address too: it may be the server they excluded and then moved.
        state.thread = {
            allowed: true,
            mode: null,
            organizationId: null,
            toolSelection: { ownerId: "bob", ownerServerKeys: ["mcp=https%3A%2F%2Fdocs.example%2Fmcp"], selection: edited },
        };

        expect(await statusOf("search")).toBe(403);

        // The caller owns the bot: which of their servers the exclusion meant cannot be told, so none is trusted.
        state.thread = { allowed: true, mode: null, organizationId: null, toolSelection: { ownerId: "alice", ownerServerKeys: [], selection: edited } };

        expect(await statusOf("search")).toBe(403);

        // An exact key still names the collaborator's server.
        state.thread = {
            allowed: true,
            mode: null,
            organizationId: null,
            toolSelection: { ownerId: "bob", ownerServerKeys: [], selection: { exclude: ["mcp=https%3A%2F%2Fdocs.example%2Fmcp:search"] } },
        };

        expect(await statusOf("search")).toBe(403);
    });

    it("refuses an allowed server's call when the caller's saved servers cannot be read, rather than reading them as none", async () => {
        const url = "https://docs.example/mcp";
        const allowed = { allow: ["mcp=https%3A%2F%2Fdocs.example%2Fmcp:*"], exclude: [] };

        state.config = { enabled: true, headers: [{ key: "Authorization", value: "Bearer fresh" }], name: "Docs", protocol: "http", url };
        state.overrides = { [(await serverToolDescriptors({ name: "Docs", url }))("search").key]: "auto" };
        state.thread = { allowed: true, mode: null, organizationId: null, toolSelection: { ownerId: "alice", ownerServerKeys: [], selection: allowed } };
        state.savedServers = [{ name: "Docs", url }];

        const statusOf = async (): Promise<number> => {
            const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Docs", toolName: "search" }));

            return response.status;
        };

        expect(await statusOf()).toBe(200);

        // Another saved server at the address: the allowed key would admit both.
        state.savedServers = [
            { name: "Docs", url },
            { name: "Docs (work)", url },
        ];

        expect(await statusOf()).toBe(403);

        // A lookup that failed is not an exclusion: still not run, but said to be a check to retry.
        state.savedServers = "fail";

        expect(await statusOf()).toBe(503);
    });

    it("refuses a call that names no chat when any of the caller's bots has a selection, or when that cannot be read", async () => {
        oauthConfig("fresh");

        const allowed = await callMCPToolFromAppHttpAction(context, bare("search"));

        expect(allowed.status).toBe(200);

        state.botWithSelection = true;

        const refused = await callMCPToolFromAppHttpAction(context, bare("search"));

        expect(refused.status).toBe(403);
        expect(await refused.json()).toStrictEqual({ error: expect.stringContaining("needs the chat") });

        state.botWithSelection = "fail";

        const unreadable = await callMCPToolFromAppHttpAction(context, bare("search"));

        expect(unreadable.status).toBe(503);
        expect(await unreadable.json()).toStrictEqual({ error: expect.stringContaining("could not be checked") });
    });

    it("offers a read-only connection only the tools the server marks read only, even one the user allowed to write", async () => {
        oauthConfig("fresh");
        state.thread = { allowed: true, connectorAccess: [{ connectorSlug: "notion", level: "read_only" }], mode: null };
        state.overrides = { "connector:notion:create_page": "auto" };

        const write = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));
        const read = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(write.status).toBe(403);
        await expect(write.json()).resolves.toMatchObject({ error: expect.stringContaining("read only") });
        expect(read.status).toBe(200);
    });

    it("holds a call that names no thread to the strictest level any of the caller's teammates has on that connection", async () => {
        oauthConfig("fresh");
        state.access = [
            { connectorSlug: "notion", level: "read_write" },
            { connectorSlug: "notion", level: "read_only" },
        ];
        state.overrides = { "connector:notion:create_page": "auto" };

        const write = await callMCPToolFromAppHttpAction(context, bare("create_page"));
        const read = await callMCPToolFromAppHttpAction(context, bare("search"));

        expect(write.status).toBe(403);
        expect(read.status).toBe(200);
    });

    it("refuses a thread-less call on a connection a teammate set to none, whatever the override", async () => {
        oauthConfig("fresh");
        state.access = [{ connectorSlug: "notion", level: "none" }];
        state.overrides = { "connector:notion:search": "auto" };

        const response = await callMCPToolFromAppHttpAction(
            context,
            new Request("https://backend.example.com/mcp/tool", {
                body: JSON.stringify({ arguments: {}, serverName: "Notion", toolName: "search" }),
                method: "POST",
            }),
        );

        expect(response.status).toBe(403);
    });

    it("fails closed when the teammate's access cannot be read: the connection runs nothing", async () => {
        oauthConfig("fresh");
        state.accessFails = true;

        const response = await callMCPToolFromAppHttpAction(
            context,
            new Request("https://backend.example.com/mcp/tool", {
                body: JSON.stringify({ arguments: {}, serverName: "Notion", toolName: "search" }),
                method: "POST",
            }),
        );

        expect(response.status).toBe(403);
        expect(state.connects).toBe(0);
    });

    it("applies a shared thread's owner's connection settings, read on the owner's shard, not the caller's", async () => {
        oauthConfig("fresh");
        state.shard = "owner";
        state.thread = { allowed: true, connectorAccess: [{ connectorSlug: "notion", level: "none" }], mode: null };

        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "search" }));

        expect(response.status).toBe(403);
        expect(state.crossed).toStrictEqual(["owner"]);
    });

    it("keeps a tool that needs approval refused under full access: an iframe is not the model's turn", async () => {
        oauthConfig("fresh");
        state.thread = { allowed: true, mode: "full", organizationId: null };

        // Unannotated: the default is `ask`, which `full` would lift to `auto` for the model's own calls.
        const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "create_page" }));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("needs your approval") });
    });

    it.each<Record<string, string>>([{}, { "connector:notion:send_email": "auto" }])(
        "sends a tool that sends to the chat, not to an Allow that is ignored (overrides %o)",
        async (overrides) => {
            oauthConfig("fresh");
            state.overrides = overrides;

            const response = await callMCPToolFromAppHttpAction(context, post({ arguments: {}, serverName: "Notion", toolName: "send_email" }));
            const { error } = (await response.json()) as { error: string };

            expect(response.status).toBe(403);
            expect(error).toContain("Ask for it in the chat");
            expect(error).not.toContain('"Allow"');
        },
    );
});
