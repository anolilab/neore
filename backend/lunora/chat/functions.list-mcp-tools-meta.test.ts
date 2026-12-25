/**
 * The tool metadata the chat page asks for connects to the person's servers, so it applies their own choice of servers for the chat's
 * project like every other path that connects (`projects/tool-choice.ts`): a server the choice leaves out is never set up or connected,
 * and a call naming no chat lists nothing while the person keeps a choice for a project they can still read.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { connectorServerKey, mcpServerKey } from "../bots/tool-selectors";
import schema from "../schema";
import { listMCPToolsMeta } from "./functions";

const OWNER = "user-owner";
const DOCS = "https://docs.example/mcp";
const NOTES = "https://notes.example/mcp";

const { connected, registry, resolved } = vi.hoisted(() => {
    return {
        connected: [] as string[],
        registry: new Map<string, unknown>(),
        resolved: { keep: undefined as undefined | { server?: (server: { name: string; url: string }, shared: ReadonlySet<string>) => boolean } },
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

// Both of the person's servers are saved and enabled. The real lookup only withholds a left-out server's token and returns it as saved,
// so this one filters nothing: the action itself must leave the server out.
vi.mock("../connectors/lib/user-mcp-servers", () => {
    return {
        resolveUserMcpServers: async (_ctx: unknown, _userId: string, keep?: typeof resolved.keep) => {
            resolved.keep = keep;

            return [
                { enabled: true, name: "docs", protocol: "http", url: DOCS },
                { enabled: true, name: "notes", protocol: "http", url: NOTES },
            ];
        },
    };
});
vi.mock("@ai-sdk/mcp", () => {
    return {
        createMCPClient: async ({ transport }: { transport: { url: string } }) => {
            connected.push(transport.url);

            return {
                close: async () => undefined,
                listTools: async () => {
                    return { tools: [] };
                },
            };
        },
    };
});
vi.mock("./lib/mcp-tools", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), assertSafeMcpUrl: () => undefined };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "projects_tool_choice", await import("../projects/tool-choice"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
    connected.length = 0;
    resolved.keep = undefined;
});

afterEach(() => {
    harness.close();
});

const seed = async (choice: string[] | null) =>
    await harness.run(async (ctx: any) => {
        const projectId = await ctx.db.insert("projects", { createdAt: 0, title: "Billing", userId: OWNER });
        const threadId = await ctx.db.insert("threads", { model: "gpt-4o", projectId, status: "active", title: "Plan", userId: OWNER });

        if (choice !== null) {
            await ctx.db.insert("userSettings", { projectToolChoices: { [projectId]: choice }, userId: OWNER });
        }

        return { threadId: threadId as string };
    });

const list = async (args: { threadId?: string }) =>
    (await harness.withIdentity({ userId: OWNER } as never).action(listMCPToolsMeta as never, args as never)) as { servers: { name: string }[] };

const namesOf = async (args: { threadId?: string }): Promise<string[]> => {
    const { servers } = await list(args);

    return servers.map((server) => server.name);
};

describe("listMCPToolsMeta", () => {
    it("connects only to the servers the chat's project choice keeps", async () => {
        const { threadId } = await seed([mcpServerKey(DOCS) ?? ""]);

        expect(await namesOf({ threadId })).toEqual(["docs"]);
        expect(connected).toEqual([DOCS]);
    });

    it("connects to none when the choice is an empty list, and to every server when the project has no choice", async () => {
        const { threadId } = await seed([connectorServerKey("gmail") ?? ""]);

        expect(await namesOf({ threadId })).toEqual([]);
        expect(connected).toEqual([]);

        const free = await seed(null);

        expect(await namesOf({ threadId: free.threadId })).toEqual(["docs", "notes"]);
        expect(connected).toEqual([DOCS, NOTES]);
    });

    it("treats a chat that is not the caller's own like a call naming no chat: nothing while they keep a choice, every server otherwise", async () => {
        const { threadId } = await seed([mcpServerKey(DOCS) ?? ""]);
        const elsewhere = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { model: "gpt-4o", status: "active", title: "Theirs", userId: "someone-else" }),
        );

        expect(await namesOf({ threadId: elsewhere as string })).toEqual([]);
        expect(connected).toEqual([]);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.userSettings.findFirst({ where: { userId: OWNER } });

            await ctx.db.delete("userSettings", row._id);
        });

        expect(await namesOf({ threadId: elsewhere as string })).toEqual(["docs", "notes"]);
        expect(threadId).toBeDefined();
    });

    it("lists nothing for a call that names no chat while the person keeps a choice for a project they can read", async () => {
        await seed([mcpServerKey(DOCS) ?? ""]);

        expect(await list({})).toEqual({ servers: [] });
        expect(connected).toEqual([]);
    });

    it("lists every server for a call that names no chat when the person made no choice", async () => {
        await seed(null);

        expect(await namesOf({})).toEqual(["docs", "notes"]);
    });
});
