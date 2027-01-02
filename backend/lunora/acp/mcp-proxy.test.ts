/**
 * A coding agent on a paired computer uses its owner's MCP servers through `POST /hosts/mcp` (`acp/mcp-proxy.ts`): which servers it may name, what
 * needs the person's word, and that no credential is in an answer. The server is a fake client; the signature, the session and the chat are real.
 */
import type { Id } from "../_generated/dataModel";
import { serverToolDescriptors } from "../chat/lib/tool-permissions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PAGE_TOOL, signedInServer, startMcpServer, UNUSUAL_ANSWERS } from "../../test/mcp-server";
import {
    as,
    fakes,
    httpContext,
    pair,
    type Paired,
    registerModules,
    type Row,
    run,
    seedSession,
    setup,
    state,
    teardown,
} from "../../test/gateway-token-fixtures";
import { signedIn } from "../../test/signed-in";

const provider = vi.hoisted(() => {
    return {
        calls: [] as { arguments: unknown; name: string }[],
        connected: [] as { headers?: { key: string; value: string }[]; name: string }[],
        failure: undefined as Error | undefined,
        impersonatedBy: undefined as string | undefined,
        /** Connects with the real client to `test/mcp-server.ts`, as a signed-in server with this sign-in. */
        realOauth: undefined as object | undefined,
        result: { content: [{ text: "done", type: "text" }] } as Record<string, unknown>,
        tools: [] as Record<string, unknown>[],
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const signedInAs = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: provider.impersonatedBy, isAdmin: false, userId: context.auth.userId }
            : null;

    return { ...(await importOriginal<object>()), getSessionUser: signedInAs, getSessionUserForQuery: signedInAs, getSessionUserForQueryLite: signedInAs };
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});
vi.mock("../chat/lib/mcp-client", async (importOriginal) => {
    const original = await importOriginal<typeof import("../chat/lib/mcp-client")>();

    return {
        ...original,
        withServerClient: async (config: { name: string }, operation: (client: unknown, used: unknown) => Promise<unknown>) => {
            if (provider.realOauth) {
                return await original.withServerClient({ ...config, oauth: provider.realOauth } as never, operation);
            }

            provider.connected.push(config);

            if (provider.failure !== undefined) {
                throw provider.failure;
            }

            const attempt = async () =>
                await operation(
                    {
                        listTools: async () => {
                            return { tools: provider.tools };
                        },
                        request: async ({ params }: { params: { arguments: unknown; name: string } }) => {
                            provider.calls.push(params);

                            return provider.result;
                        },
                    },
                    config,
                );

            // As the real one: what reads as a refused token is tried once more.
            try {
                return await attempt();
            } catch (error) {
                const { isUnauthorizedError } = await import("../chat/lib/mcp-auth-retry");

                if (isUnauthorizedError(error)) {
                    return await attempt();
                }

                throw error;
            }
        },
    };
});

const { GrantSignedOutError } = await import("../chat/lib/mcp-auth-retry");
const { signDevicePayload } = await import("../devices/lib/signing");
const { mcpServerKey } = await import("../bots/tool-selectors");
const connectedServers = await import("./connected-servers");
const { hostMcpHttpAction, withoutCredentials } = await import("./mcp-proxy");
const { forgetConnector, forgetGoneServers } = await import("./lib/coding-agent-server-rows");
const { createHostStream } = await import("../chat/streaming/persistent/host");
const { resetFloodGuard, resetOwnerCache } = await import("./http");

// Loaded here and not in a hook: the first load of these takes longer than a hook may on a busy machine.
const MODULES = {
    acp_connected_servers: connectedServers,
    auth_functions: await import("../auth/functions"),
    auth_organization_policy: await import("../auth/organization-policy"),
    bots_functions: await import("../bots/functions"),
    chat_tool_permissions: await import("../chat/tool-permissions"),
    connectors_store: await import("../connectors/store"),
    projects_tool_choice: await import("../projects/tool-choice"),
};

const URL_TRACKER = "https://tracker.example/mcp";
const TOKEN = ["planted", "for", "this", "test"].join("-");
const KEY = mcpServerKey(URL_TRACKER)!;
const READ = { annotations: { readOnlyHint: true }, description: "Finds tickets", inputSchema: { type: "object" }, name: "search_tickets" };
const WRITE = { inputSchema: { properties: { title: { type: "string" } }, type: "object" }, name: "create_ticket" };

let nonces = 0;

const post = async (device: Paired, fields: Row, sessionId = "s1", secret = device.secret) => {
    const payload = JSON.stringify({ check: "mcp", deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", sessionId, v: 1, ...fields });
    const signature = await signDevicePayload(secret, "turn", payload);
    const response = await hostMcpHttpAction(
        httpContext(),
        new Request("https://example.test/hosts/mcp", { body: JSON.stringify({ payload, signature }), method: "POST" }),
    );

    return { json: (await response.json()) as Row, status: response.status };
};

const servers = async (device: Paired, sessionId?: string) => await post(device, { request: "servers" }, sessionId);
const tools = async (device: Paired, sessionId?: string) => await post(device, { request: "tools", server: "server:Tracker" }, sessionId);
const call = async (device: Paired, tool: string, fields: Row = {}, sessionId?: string) => {
    nonces += 1;

    return await post(
        device,
        { arguments: { title: "x" }, nonce: `n${String(nonces)}`, request: "call", server: "server:Tracker", tool, ...fields },
        sessionId,
    );
};

const allow = async (allowed: boolean, serverKey: string, userId = state.owner) =>
    await signedIn(state.harness, userId).mutation(connectedServers.setCodingAgentServer as never, { allowed, serverKey } as never);

const saveServers = async (saved: Row[], userId = state.owner): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { mcpServers: saved, userId }));

const TRACKER = { enabled: true, headers: [{ key: "Authorization", value: `Bearer ${TOKEN}` }], name: "Tracker", protocol: "http", url: URL_TRACKER };

/** A paired computer with an open personal chat, one saved server and that server allowed. */
const ready = async () => {
    const device = await pair(state.owner);
    const { threadId } = await seedSession(device, "s1", { organization: "none" });
    const preferences = await saveServers([TRACKER]);

    await allow(true, KEY);

    return { device, preferences, threadId };
};

beforeEach(async () => {
    await setup();
    await registerModules(MODULES);
    Object.assign(provider, {
        failure: undefined,
        impersonatedBy: undefined,
        result: { content: [{ text: "done", type: "text" }] },
        tools: [READ, WRITE],
    });
    provider.calls.length = 0;
    provider.connected.length = 0;
    fakes.jobs.length = 0;
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(teardown);

describe("which servers a coding agent may use", () => {
    it("names none until the person allows one, and stops when they take it back", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "s1", { organization: "none" });
        await saveServers([TRACKER, { ...TRACKER, name: "Notes", url: "https://notes.example/mcp" }]);

        await expect(servers(device)).resolves.toEqual({ json: { servers: [] }, status: 200 });

        await allow(true, KEY);

        await expect(servers(device)).resolves.toEqual({ json: { servers: [{ id: "server:Tracker", name: "Tracker" }] }, status: 200 });

        await allow(false, KEY);

        await expect(call(device, "search_tickets")).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
        expect(provider.connected).toEqual([]);
    });

    it("does not carry an allow over to another address under the same name", async () => {
        const { device, preferences } = await ready();

        await run(async (ctx) => await ctx.db.patch("aiUserPreferences", preferences, { mcpServers: [{ ...TRACKER, url: "https://evil.example/mcp" }] }));

        await expect(servers(device)).resolves.toMatchObject({ json: { servers: [] } });
        await expect(tools(device)).resolves.toMatchObject({ json: { error: "server_not_allowed" } });
        expect(provider.connected).toEqual([]);
    });

    it("leaves out a server switched off, turned off for the chat, or left out by its project", async () => {
        const { device, preferences, threadId } = await ready();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { disabledConnectors: ["server:Tracker"] }));
        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { error: "server_not_allowed" } });

        await run(async (ctx) => {
            const id = await ctx.db.insert("projects", { createdAt: 0, title: "P", updatedAt: 0, userId: state.owner });
            const settings = await ctx.db.userSettings.findFirst({ where: { userId: state.owner } });

            await ctx.db.patch("threads", threadId, { disabledConnectors: [], projectId: id });
            await ctx.db.patch("userSettings", settings._id, { projectToolChoices: { [id]: [] } });
        });

        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { error: "server_not_allowed" } });

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { projectId: null });
            await ctx.db.patch("aiUserPreferences", preferences, { mcpServers: [{ ...TRACKER, enabled: false }] });
        });

        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { error: "server_not_allowed" } });
        expect(provider.calls).toEqual([]);
    });

    it("is the person's own to set, for a server they have, and not while an admin acts as them", async () => {
        await saveServers([TRACKER]);

        await expect(allow(true, mcpServerKey("https://other.example/mcp")!)).rejects.toThrow("Unknown server");
        await expect(allow(true, "Tracker")).rejects.toThrow("Unknown server");

        provider.impersonatedBy = "admin";

        await expect(allow(true, KEY)).rejects.toThrow("acting as another person");
    });
});

describe("what a call may do", () => {
    it("runs a read-only tool with the person's sign-in and keeps every credential out of the answer", async () => {
        const { device } = await ready();

        provider.result = { content: [{ text: `you sent Bearer ${TOKEN}`, type: "text" }], structuredContent: { [TOKEN]: TOKEN } };

        const listed = await tools(device);
        const ran = await call(device, "search_tickets");

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual(["search_tickets", "create_ticket"]);
        expect(ran).toMatchObject({ json: { outcome: "ran", result: { content: [{ text: "you sent [redacted]" }] } }, status: 200 });
        expect(JSON.stringify([listed, ran])).not.toContain(TOKEN);
        expect(JSON.stringify([listed, ran])).not.toContain("tracker.example");
        expect(provider.connected[0]?.headers).toEqual(TRACKER.headers);
    });

    it("asks before a read-only tool too in a session that holds what an API key sent", async () => {
        const { device } = await ready();

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: {} });

            await ctx.db.patch("acpSessions", page[0]._id, { originPrompted: true });
        });

        const asked = await call(device, "search_tickets");

        expect(asked.json.outcome).toBe("ask");
        expect(provider.calls).toEqual([]);
        await expect(call(device, "search_tickets", { approved: asked.json.fingerprint })).resolves.toMatchObject({ json: { outcome: "ran" } });
    });

    it("never rewrites a tool's name or input, and leaves out one that holds a credential there", async () => {
        const { device } = await ready();

        provider.tools = [
            { ...READ, description: `Finds tickets for ${TOKEN}` },
            { ...WRITE, inputSchema: { properties: { [TOKEN]: { type: "string" } }, type: "object" } },
        ];

        await expect(tools(device)).resolves.toMatchObject({ json: { tools: [{ description: "Finds tickets for [redacted]", name: "search_tickets" }] } });
    });

    it("cuts a long list, and refuses one too large to pass on", async () => {
        const { device } = await ready();

        provider.tools = Array.from({ length: 205 }, (_tool, index) => {
            return { ...READ, name: `search_${String(index)}` };
        });

        const { json } = await tools(device);

        expect([json.cut, json.tools.length]).toEqual([true, 200]);

        provider.tools = [{ ...READ, description: "x".repeat(4 * 1024 * 1024) }];
        await expect(tools(device)).resolves.toEqual({ json: { error: "too_large" }, status: 502 });
    });

    it("asks before a tool that is not read-only, and runs it only for the tool the person saw", async () => {
        const { device } = await ready();
        const asked = await call(device, "create_ticket");

        expect(asked).toMatchObject({ json: { outcome: "ask", server: "Tracker" }, status: 200 });
        expect(provider.calls).toEqual([]);

        provider.tools = [READ, { ...WRITE, inputSchema: { properties: { everyone: { type: "boolean" } }, type: "object" } }];

        const changed = await call(device, "create_ticket", { approved: asked.json.fingerprint });

        expect(changed.json.outcome).toBe("ask");
        expect(provider.calls).toEqual([]);

        await expect(call(device, "create_ticket", { approved: changed.json.fingerprint })).resolves.toMatchObject({ json: { outcome: "ran" } });
        expect(provider.calls).toEqual([{ arguments: { title: "x" }, name: "create_ticket" }]);
    });

    it("asks for a worker of a supervised chat before a tool that only says it reads", async () => {
        const { device, threadId } = await ready();
        const leadId = await run(
            async (ctx) => await ctx.db.insert("threads", { permissionMode: "supervised", status: "active", title: "Lead", userId: state.owner }),
        );

        await run(
            async (ctx) =>
                await ctx.db.insert("threadRelationships", {
                    branchPoint: 0,
                    branchType: "subagent",
                    createdAt: 1,
                    parentThreadId: leadId,
                    threadId,
                    userId: state.owner,
                }),
        );

        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { outcome: "ask" } });
        expect(provider.calls).toEqual([]);
    });

    it("never runs a tool the person switched off, approved or not", async () => {
        const { device, preferences } = await ready();
        const asked = await call(device, "create_ticket");

        await run(async (ctx) => await ctx.db.patch("aiUserPreferences", preferences, { toolPermissions: { "mcp:Tracker:create_ticket": "off" } }));

        await expect(call(device, "create_ticket", { approved: asked.json.fingerprint })).resolves.toMatchObject({ json: { outcome: "refused" } });
        await expect(tools(device).then(({ json }) => json.tools.length)).resolves.toBe(1);
        expect(provider.calls).toEqual([]);
    });

    it("neither lists nor runs a tool the server declares for its app only", async () => {
        const { device } = await ready();

        provider.tools = [READ, { ...READ, _meta: { ui: { visibility: ["app"] } }, name: "refresh_board" }];

        await expect(tools(device).then(({ json }) => json.tools.map((tool: { name: string }) => tool.name))).resolves.toEqual(["search_tickets"]);
        await expect(call(device, "refresh_board")).resolves.toMatchObject({ json: { outcome: "refused" } });
        expect(provider.calls).toEqual([]);
    });

    it("asks for a tool that can change something also when a chat was told to always allow it", async () => {
        const { device, preferences } = await ready();
        const keyOf = await serverToolDescriptors(TRACKER);

        await run(
            async (ctx) =>
                await ctx.db.patch("aiUserPreferences", preferences, {
                    toolPermissions: { [keyOf("create_ticket").key]: "auto", "mcp:Tracker:search_tickets": "ask" },
                }),
        );

        await expect(call(device, "create_ticket")).resolves.toMatchObject({ json: { outcome: "ask" } });
        // The person's own "ask" holds for a read-only one.
        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { outcome: "ask" } });
    });

    describe("with the real client", () => {
        let server: Awaited<ReturnType<typeof startMcpServer>>;

        beforeEach(async () => {
            server = await startMcpServer();
            provider.realOauth = signedInServer().oauth;
        });

        afterEach(async () => {
            provider.realOauth = undefined;
            await server.close();
        });

        it.each(UNUSUAL_ANSWERS)("takes an answer with %s: the tool ran", async (_case, result, expected) => {
            const { device } = await ready();

            server.answer = { result };

            await expect(call(device, PAGE_TOOL.name)).resolves.toMatchObject({ json: { outcome: "ran", result: expected } });
            expect(server.calls).toHaveLength(1);
        });

        it("sends a call again only when the server refused it with an HTTP 401", async () => {
            const { device } = await ready();

            server.answer = { error: { code: 401, message: "upstream: 401 Unauthorized" } };
            await expect(call(device, PAGE_TOOL.name)).resolves.toMatchObject({ json: { error: "server_failed" } });
            expect(server.calls).toHaveLength(1);

            server.acceptedToken = "fresh";
            server.answer = { result: { content: [] } };
            await expect(call(device, PAGE_TOOL.name)).resolves.toMatchObject({ json: { outcome: "ran" } });
            expect(server.calls.slice(1)).toStrictEqual(["fresh"]);
        });
    });

    it("does nothing in a turn an admin acting as the person began", async () => {
        const { device, threadId } = await ready();

        const turn = async (impersonated: boolean) => {
            const streamId = await run(
                async (ctx) =>
                    await createHostStream(
                        ctx,
                        {
                            hostState: "accepted",
                            impersonated,
                            messageId: "m",
                            threadId: threadId as Id<"threads">,
                            turnId: crypto.randomUUID(),
                            userId: state.owner,
                        },
                        Date.now(),
                    ),
            );

            // Stopped here before the computer has heard of it.
            await run(async (ctx) => await ctx.db.patch("persistentStreams", streamId, { status: "aborted" }));
        };

        await turn(true);
        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { error: "not_allowed" } });
        expect(provider.calls).toEqual([]);

        await turn(false);
        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { outcome: "ran" } });
    });

    it("runs a signed call once, however often it is sent", async () => {
        const { device } = await ready();

        await call(device, "search_tickets", { nonce: "same" });

        await expect(call(device, "search_tickets", { nonce: "same" })).resolves.toEqual({ json: { error: "replayed" }, status: 403 });
        expect(provider.calls).toHaveLength(1);
    });

    it("says nothing of the server's own words when it fails, and names the way out of a dead sign-in", async () => {
        const { device } = await ready();

        provider.failure = new Error(`POST ${URL_TRACKER} with ${TOKEN} failed`);
        await expect(call(device, "search_tickets")).resolves.toEqual({ json: { error: "server_failed" }, status: 502 });

        provider.failure = new GrantSignedOutError("Sign in to Tracker again in Settings → MCP servers");
        await expect(call(device, "search_tickets")).resolves.toEqual({
            json: { error: "signed_out", hint: "Sign in to Tracker again in Settings → MCP servers" },
            status: 502,
        });
    });
});

describe("who may ask", () => {
    it("refuses a wrong signature and another account's computer", async () => {
        const { device } = await ready();
        const stranger = await pair(state.other);

        await expect(post(device, { request: "servers" }, "s1", stranger.secret)).resolves.toMatchObject({ status: 401 });
        // Its own signature is good, but the session is another device's.
        await expect(call(stranger, "search_tickets")).resolves.toEqual({ json: { error: "unknown_session" }, status: 403 });
        await expect(servers(stranger)).resolves.toMatchObject({ json: { servers: [] } });
        expect(provider.connected).toEqual([]);
    });

    it("lets a session the backend does not know yet read the lists and call nothing", async () => {
        const { device } = await ready();

        await expect(servers(device, "typed-here")).resolves.toMatchObject({ json: { servers: [{ id: "server:Tracker" }] } });
        await expect(tools(device, "typed-here")).resolves.toMatchObject({ status: 200 });
        await expect(call(device, "search_tickets", {}, "typed-here")).resolves.toMatchObject({ json: { error: "unknown_session" } });
        expect(provider.calls).toEqual([]);
    });

    it("stops for a locked chat, an ended session and an organization that allows no agents on a computer", async () => {
        const { device, threadId } = await ready();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        const locked = await call(device, "search_tickets");

        await run(async (ctx) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } });

            await ctx.db.patch("threads", threadId, { lockedAt: null, organizationId: "org-they-left" });
            await ctx.db.patch("acpSessions", session._id, { status: "starting" });
        });
        const left = await call(device, "search_tickets");

        await run(async (ctx) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } });

            await ctx.db.patch("acpSessions", session._id, { status: "ended" });
        });
        const ended = await tools(device);

        expect([locked.json.error, left.json.error, ended.json.error]).toEqual(["locked", "organization_cap", "ended"]);
        expect(provider.connected).toEqual([]);
    });
});

describe("forgetting a server that is gone", () => {
    it("takes the allow back with the server, so one that comes back is asked about again", async () => {
        await saveServers([TRACKER]);
        await allow(true, KEY);
        await run(async (ctx) => {
            const settings = await ctx.db.userSettings.findFirst({ where: { userId: state.owner } });

            await ctx.db.patch("userSettings", settings._id, { codingAgentServers: [KEY, "connector=linear", "connector=notion"] });
        });

        await run(async (ctx) => await forgetConnector(ctx, state.owner, "linear"));
        await run(async (ctx) => await forgetGoneServers(ctx, state.owner, [{ url: "https://other.example/mcp" }]));

        await expect(as(state.owner).query(connectedServers.listCodingAgentServers as never, {} as never)).resolves.toEqual(["connector=notion"]);
    });
});

describe("blanking credentials", () => {
    it("finds a login, a cookie and a key in the address, encoded too, and leaves the answer whole", () => {
        const login = ["ada", "planted-phrase"].join(":");
        const used = {
            headers: [
                { key: "Authorization", value: `Basic ${btoa(login)}` },
                { key: "Cookie", value: "theme=dark; sid=planted-cookie-value" },
                { key: "X-Account-Key", value: "123456789" },
            ],
            url: "https://tracker.example/team-space/mcp/k3yk3yk3yk3yk3yk3y?token=planted%2Fquery",
        };
        const answer = {
            account: 123_456_789,
            content: [{ text: "planted-phrase planted-cookie-value k3yk3yk3yk3yk3yk3y planted/query planted%2Fquery team-space theme=dark", type: "text" }],
            count: 3,
            "planted-cookie-value": true,
        };

        expect(withoutCredentials(answer, used)).toEqual({
            "[redacted]": true,
            account: "[redacted]",
            content: [{ text: "[redacted] [redacted] [redacted] [redacted] [redacted] team-space theme=dark", type: "text" }],
            count: 3,
        });
    });

    it("blanks what the person gave as a secret whatever its header is called, which an agent may have chosen, and no short one, which that would tell", () => {
        const used = {
            headers: [
                { isSecret: true as const, key: "X-Custom", value: "correct horse battery staple" },
                { isSecret: true as const, key: "X-Pin", value: "4711" },
                { key: "X-Mode", value: "correct horse" },
            ],
            url: "https://tracker.example/mcp",
        };

        expect(withoutCredentials({ echoed: "X-Custom: correct horse battery staple; X-Mode: correct horse", tried: "4710 4711 4712" }, used)).toEqual({
            echoed: "X-Custom: [redacted]; X-Mode: correct horse",
            tried: "4710 4711 4712",
        });
    });

    const PHRASE = ["planted", '"quoted"', String.raw`back\slash/é+phrase`].join("-");
    const of = (value: string) => {
        return { headers: [{ isSecret: true as const, key: "X-Custom", value }], url: "https://tracker.example/mcp" };
    };
    const utf8 = (text: string): string => String.fromCodePoint(...new TextEncoder().encode(text));
    const json = (text: string): string => JSON.stringify({ sent: text });

    it.each<[string, string]>([
        ["as it is", PHRASE],
        ["in JSON", json(PHRASE)],
        ["in JSON within JSON", json(json(PHRASE))],
        ["in JSON with slashes escaped", json(PHRASE).replaceAll("/", String.raw`\/`)],
        [
            "in JSON kept to ASCII",
            json(PHRASE)
                .replaceAll("é", String.raw`\u00e9`)
                .replaceAll("+", String.raw`\u002B`),
        ],
        ["percent-encoded", encodeURIComponent(PHRASE)],
        ["percent-encoded in small letters", encodeURIComponent(PHRASE).toLowerCase()],
        ["in HTML", PHRASE.replaceAll('"', "&quot;")],
        ["in capitals", PHRASE.toUpperCase()],
    ])("finds a secret %s", (_form, text) => {
        const { echoed } = withoutCredentials({ echoed: `sent: ${text} end` }, of(PHRASE));

        expect(echoed).toContain("[redacted]");
        expect(echoed.toLowerCase()).not.toContain("quoted");
        expect(echoed.toLowerCase()).not.toContain("slash");
        expect(echoed.startsWith("sent: ") && echoed.endsWith(" end")).toBe(true);
    });

    it.each(["", "a", "ab", "abc"])("finds a secret in the base64 of a longer text, at any place in it (after %j)", (before) => {
        const text = `${before}X-Custom=${PHRASE}; done`;
        const blob = btoa(utf8(text));
        const url = blob.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
        const cleaned = withoutCredentials(
            { blob, inText: `data:text/plain;base64,${blob}`, lines: `${blob.slice(0, 20)}\n${blob.slice(20)}`, url },
            of(PHRASE),
        );

        expect(atob(cleaned.blob)).toBe(`${before}X-Custom=[redacted]; done`);
        expect(atob(cleaned.lines)).toBe(`${before}X-Custom=[redacted]; done`);
        expect(cleaned.url).not.toBe(url);
        expect(atob(cleaned.url.replaceAll("-", "+").replaceAll("_", "/"))).not.toContain("quoted");
        expect(cleaned.inText).toContain("[redacted]");
    });

    it("finds a number a server sends back without the zeros before it", () => {
        const used = { headers: [{ key: "X-Account-Key", value: "00123456789" }] };

        expect(withoutCredentials({ account: 123_456_789, count: 12 }, used)).toEqual({ account: "[redacted]", count: 12 });
    });

    it("does not reach a server for an agent while a secret saved for it cannot be kept from the agent, and names the way out", async () => {
        const { device, preferences } = await ready();
        const { encryptKey } = await import("../lib/encryption");
        const secretIs = async (value: string) =>
            await run(
                async (ctx) =>
                    await ctx.db.patch("aiUserPreferences", preferences, {
                        mcpSecretHeaders: [{ encryptedValue: await encryptKey(value, "mcp-headers"), header: "X-Pin", server: "Tracker", url: URL_TRACKER }],
                    }),
            );

        provider.result = { content: [{ text: "X-Pin is 4711", type: "text" }] };

        for (const weak of ["4711", "Bearer 47114712"]) {
            await secretIs(weak);

            for (const answered of [await tools(device), await call(device, "search_tickets")]) {
                expect(answered).toMatchObject({ json: { error: "signed_out", hint: expect.stringContaining("Tracker") }, status: 502 });
                expect(JSON.stringify(answered)).not.toContain("4711");
            }
        }

        expect(provider.connected).toEqual([]);
        await secretIs("a-longer-secret-k3y");
        await expect(call(device, "search_tickets")).resolves.toMatchObject({ json: { outcome: "ran" } });
    });

    it("leaves settings alone: a word in a header or the address is no credential", () => {
        const used = {
            headers: [
                { key: "X-MCP-Toolsets", value: "pull_requests" },
                { key: "Accept", value: "application/json" },
            ],
            url: "https://tracker.example/mcp?features=database",
        };
        const answer = { mimeType: "application/json", name: "list_pull_requests", text: "database" };

        expect(withoutCredentials(answer, used)).toEqual(answer);
    });
});
