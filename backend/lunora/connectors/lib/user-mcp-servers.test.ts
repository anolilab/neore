/**
 * Finding a server by name from the stored lists alone, as the MCP app proxy does under a cap: the user's own server wins a
 * name clash, as in `findUserMcpServer`, and no token is resolved.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { mcpServerKey } from "../../bots/tool-selectors";
import { getConnectorMcpServers, withMcpServerGrants } from "./grant-runtime";
import { findUserMcpServer, findUserMcpServerIdentity } from "./user-mcp-servers";

vi.mock("./grant-runtime", () => {
    return {
        getConnectorMcpServers: vi.fn(),
        withMcpServerGrants: vi.fn(),
    };
});

const ctxWith = (saved: { name: string; url: string }[], grants: { mcpUrl: string; name: string; slug: string }[]) => {
    return {
        runQuery: vi.fn(async (reference: unknown) => {
            if (reference === internal.auth.functions.getMCPServersQuery) {
                return saved;
            }

            if (reference === internal.connectors.store.listConnectorGrants) {
                return grants;
            }

            throw new Error("unexpected query");
        }),
    };
};

describe("findUserMcpServerIdentity", () => {
    it("names the user's own server when a connector shares its name", async () => {
        const ctx = ctxWith([{ name: "Notion", url: "https://own.example/mcp" }], [{ mcpUrl: "https://notion.example/mcp", name: "Notion", slug: "notion" }]);

        await expect(findUserMcpServerIdentity(ctx as never, "alice", "Notion")).resolves.toStrictEqual({ name: "Notion", url: "https://own.example/mcp" });
    });

    it("names a connector by its slug", async () => {
        const ctx = ctxWith([], [{ mcpUrl: "https://notion.example/mcp", name: "Notion", slug: "notion" }]);

        await expect(findUserMcpServerIdentity(ctx as never, "alice", "Notion")).resolves.toStrictEqual({
            connectorSlug: "notion",
            name: "Notion",
            url: "https://notion.example/mcp",
        });
    });

    it("finds nothing for a name the user has no server for", async () => {
        await expect(findUserMcpServerIdentity(ctxWith([], []) as never, "alice", "Elsewhere")).resolves.toBeNull();
    });
});

describe("findUserMcpServer with a choice of servers", () => {
    const docs = { enabled: true, name: "Docs", protocol: "http" as const, url: "https://docs.example/mcp" };

    const lookup = async (keep?: Parameters<typeof findUserMcpServer>[3]) => {
        // The saved list as it stands when the server is resolved, whatever it said when the caller first looked.
        vi.mocked(withMcpServerGrants).mockImplementation(async (_ctx, _userId, servers) => servers);
        vi.mocked(getConnectorMcpServers).mockResolvedValue([]);

        return await findUserMcpServer(ctxWith([docs], []) as never, "alice", "Docs", keep);
    };

    it("returns the server when no choice narrows, or the choice keeps it", async () => {
        await expect(lookup()).resolves.toStrictEqual(docs);
        await expect(lookup({ server: () => true })).resolves.toStrictEqual(docs);
    });

    it("returns nothing for a server the choice leaves out, though it was saved under the name that was checked", async () => {
        await expect(lookup({ server: () => false })).resolves.toBeNull();
    });

    it("hands each rule the server as it is saved now, so an address edited since the first look is judged by its new address", async () => {
        const kept = ["https://docs.example/mcp"];

        await expect(lookup({ server: (server) => kept.includes(server.url) })).resolves.toStrictEqual(docs);

        kept.length = 0;
        kept.push("https://other.example/mcp");

        await expect(lookup({ server: (server) => kept.includes(server.url) })).resolves.toBeNull();
    });

    it("refuses both servers of an address the list it resolves shares, though the caller's own check saw only one", async () => {
        const docsKey = mcpServerKey(docs.url) ?? "";
        // The caller allowed Docs by its address; a second server at that address was saved after the caller's read.
        const keep = { server: (server: { url: string }, shared: ReadonlySet<string>) => server.url === docs.url && !shared.has(docsKey) };
        const copy = { ...docs, name: "Docs copy" };

        vi.mocked(withMcpServerGrants).mockImplementation(async (_ctx, _userId, servers) => servers);
        vi.mocked(getConnectorMcpServers).mockResolvedValue([]);

        await expect(findUserMcpServer(ctxWith([docs], []) as never, "alice", "Docs", keep)).resolves.toStrictEqual(docs);

        const both = ctxWith([docs, copy], []) as never;

        await expect(findUserMcpServer(both, "alice", "Docs", keep)).resolves.toBeNull();
        await expect(findUserMcpServer(both, "alice", "Docs copy", keep)).resolves.toBeNull();
        // No sign-in is set up for either: the rule is applied to the same list before the tokens.
        const offered = vi.mocked(withMcpServerGrants).mock.calls.at(-1)?.[3]?.keep;

        expect([docs, copy].map((server) => offered?.(server))).toStrictEqual([false, false]);
    });

    it("sets up sign-ins and connectors only for what the choice keeps", async () => {
        const server = vi.fn(() => false);
        const keep = { connector: (slug: string) => slug === "notion", server };

        await lookup(keep);

        // Each saved server is judged by the rule with the shared addresses of the list this lookup read.
        const offered = vi.mocked(withMcpServerGrants).mock.calls.at(-1)?.[3]?.keep;

        expect(offered?.(docs)).toBe(false);
        expect(server).toHaveBeenCalledWith(docs, new Set());
        expect(vi.mocked(getConnectorMcpServers).mock.calls.at(-1)?.[2]).toBe(keep.connector);
    });
});
