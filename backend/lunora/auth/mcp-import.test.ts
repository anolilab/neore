/**
 * Saving the servers ticked in an MCP import as drafts: what is written (switched-off name, protocol and address only), what is
 * refused per entry and why, that the rest of the settings row stays as it was, and that nothing secret or identifying is
 * answered or logged.
 */

/* eslint-disable no-template-curly-in-string -- test data: a variable reference the import must refuse, never expanded */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn, signedInNotOwn } from "../../test/signed-in";
import { beginAccountMove } from "../lib/account-moves";
import schema from "../schema";
import { importMcpServers, MAX_IMPORT_SERVERS, MAX_SAVED_SERVERS } from "./mcp-import";

/** The scheme the import must refuse, spelt apart so no lint rule rewrites the test data. */
const PLAIN = "http";
const USER = "user-mcp-import";

const session = vi.hoisted(() => {
    return { current: undefined as unknown };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fake = async () => session.current;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: fake,
        getSessionUserForQuery: fake,
        getSessionUserForQueryLite: fake,
        getSessionUserWithAnonymous: fake,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

// `aiUserPreferences` is audited; its trigger writes a `.global()` table the harness cannot hold.
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

/** A secret-looking string, assembled here so no literal in the source looks like one. */
const canary = (tag: string): string => `${tag}${"Zq8Lm".repeat(7)}`;

type Harness = ReturnType<typeof lunoraTest>;
type Server = { enabled: boolean; headers?: { key: string; value: string }[]; icon?: string; name: string; protocol: "http" | "sse"; url: string };

let harness: Harness;

/** The person on a live web sign-in of their own: an import from any other is refused. */
const as = () => signedIn(harness, USER);
const send = async (servers: { name: string; protocol: "http" | "sse"; url: string }[]) =>
    (await as().mutation(importMcpServers as never, { servers } as never)) as {
        results: { code?: string; status: string }[];
    };
const entry = (name: string, url: string, protocol: "http" | "sse" = "http") => {
    return { name, protocol, url };
};
const row = async () =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("aiUserPreferences")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .unique(),
    );
const servers = async (): Promise<Server[]> => {
    const stored = await row();

    return stored.mcpServers;
};
const seed = async (fields: Record<string, unknown>) =>
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("aiUserPreferences", { userId: USER, ...fields });
    });

beforeEach(() => {
    session.current = { activeOrganization: null, email: "a@example.com", image: null, isAdmin: false, name: "A", plan: "free", userId: USER };
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

describe("importing MCP servers as drafts", () => {
    it("writes a switched-off draft with a name, protocol and address and nothing else, creating the row when there is none", async () => {
        const { results } = await send([entry("Docs", "https://Docs.Example.com/mcp"), entry("Feed", "https://feed.example.com/sse", "sse")]);

        expect(results).toStrictEqual([{ status: "written" }, { status: "written" }]);
        expect(await servers()).toStrictEqual([
            { enabled: false, name: "Docs", protocol: "http", url: "https://docs.example.com/mcp" },
            { enabled: false, name: "Feed", protocol: "sse", url: "https://feed.example.com/sse" },
        ]);
    });

    it("keeps every saved server byte for byte, and leaves header secrets and trust alone", async () => {
        const saved: Server[] = [
            { enabled: true, headers: [{ key: "X-Api", value: "kept" }], icon: "i", name: "Saved", protocol: "http", url: "https://saved.example.com/mcp?x=1" },
            { enabled: false, name: "Other", protocol: "sse", url: `${PLAIN}://old.example.com/sse` },
        ];
        const secrets = [{ encryptedValue: "c1:abc", header: "X-Api", server: "Saved", url: "https://saved.example.com/mcp?x=1" }];
        const trusted = ["mcp:Saved|https://saved.example.com/mcp?x=1", "connector:notion"];

        await seed({ lowRiskTrustedServers: trusted, mcpSecretHeaders: secrets, mcpServers: saved });
        await send([entry("New", "https://new.example.com/mcp")]);

        const after = await row();

        expect(after.mcpServers.slice(0, 2)).toStrictEqual(saved);
        expect(after.mcpServers[2]).toStrictEqual({ enabled: false, name: "New", protocol: "http", url: "https://new.example.com/mcp" });
        expect(after.mcpSecretHeaders).toStrictEqual(secrets);
        expect(after.lowRiskTrustedServers).toStrictEqual(trusted);
    });

    it("answers already added for an address that is saved, however it was spelt, and for a repeat, and writes nothing", async () => {
        await seed({ mcpServers: [{ enabled: true, name: "Mine", protocol: "sse", url: "https://Docs.Example.com:443/mcp" }] });

        const first = await send([entry("Docs", "https://docs.example.com/mcp")]);
        const before = await row();

        expect(first.results).toStrictEqual([{ status: "already_added" }]);
        expect(before.mcpServers).toHaveLength(1);

        await send([entry("Fresh", "https://fresh.example.com/mcp")]);
        const again = await send([entry("Fresh", "https://fresh.example.com/mcp")]);
        const after = await row();

        expect(again.results).toStrictEqual([{ status: "already_added" }]);
        expect(after.mcpServers).toHaveLength(2);
    });

    it("does not touch the row when nothing is new", async () => {
        await send([entry("Bad", `${PLAIN}://example.com/mcp`)]);

        expect(await row()).toBeNull();
    });

    it.each([
        ["a private name", "https://intranet/mcp", "needs_computer"],
        ["a host only the runtime's own guard knows", "https://metadata.aws/mcp", "needs_computer"],
        ["plain http", `${PLAIN}://example.com/mcp`, "needs_computer"],
        ["userinfo", "https://user:pw@example.com/mcp", "may_carry_key"],
        ["a variable", "https://example.com/${HOME}/mcp", "bad_address"],
    ])("refuses %s, with a code and no write", async (_label, url, code) => {
        const { results } = await send([entry("Server", url)]);

        expect(results).toStrictEqual([{ code, status: "refused" }]);
        expect(await row()).toBeNull();
    });

    it("refuses a reserved, empty or colliding name for that entry only", async () => {
        await seed({ mcpServers: [{ enabled: true, name: "My Server", protocol: "http", url: "https://mine.example.com/mcp" }] });

        const { results } = await send([
            entry("p_notes", "https://a.example.com/mcp"),
            entry("P_Notes", "https://b.example.com/mcp"),
            entry("__proto__", "https://c.example.com/mcp"),
            entry("\u{200B} ", "https://d.example.com/mcp"),
            entry("my_server", "https://e.example.com/mcp"),
            entry("Fine", "https://f.example.com/mcp"),
            entry("fine", "https://g.example.com/mcp"),
            entry("Twin", "https://f.example.com/mcp"),
            entry("P&L", "https://h.example.com/mcp"),
        ]);

        expect(results).toStrictEqual([
            { code: "reserved_name", status: "refused" },
            { code: "reserved_name", status: "refused" },
            { code: "reserved_name", status: "refused" },
            { code: "invalid_name", status: "refused" },
            { code: "name_taken", status: "refused" },
            { status: "written" },
            { code: "name_taken", status: "refused" },
            { status: "already_added" },
            { status: "written" },
        ]);
        const stored = await servers();
        const names = stored.map((server) => server.name);

        expect(names).toStrictEqual(["My Server", "Fine", "P&L"]);
    });

    it("cleans a name of hidden characters and cuts it to 64", async () => {
        await send([entry(`  Ba\u{202E}d${"n".repeat(100)}`, "https://x.example.com/mcp")]);

        const [server] = await servers();

        expect(server?.name).toBe(`Bad${"n".repeat(61)}`);
    });

    it("stops adding once the saved list holds 100, and says so per entry", async () => {
        const saved = Array.from({ length: MAX_SAVED_SERVERS - 1 }, (_value, index) => {
            return { enabled: true, name: `old${String(index)}`, protocol: "http" as const, url: `https://old${String(index)}.example.com/mcp` };
        });

        await seed({ mcpServers: saved });

        const { results } = await send([entry("One", "https://one.example.com/mcp"), entry("Two", "https://two.example.com/mcp")]);
        const stored = await servers();

        expect(results).toStrictEqual([{ status: "written" }, { code: "list_full", status: "refused" }]);
        expect(stored).toHaveLength(MAX_SAVED_SERVERS);
    });

    it("refuses more than 25 servers in one request, and accepts 25", async () => {
        const many = (count: number) =>
            Array.from({ length: count }, (_value, index) => entry(`s${String(index)}`, `https://s${String(index)}.example.com/mcp`));

        await expect(send(many(MAX_IMPORT_SERVERS + 1))).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.servers") });
        expect(await row()).toBeNull();

        const { results } = await send(many(MAX_IMPORT_SERVERS));

        expect(results.every((result) => result.status === "written")).toBe(true);
    });

    it("refuses an account that is being deleted or merged, and an impersonated session, writing nothing", async () => {
        await harness.run(async (ctx: any) => await beginAccountMove(ctx, USER, "erasing", Date.now()));
        await expect(send([entry("A", "https://a.example.com/mcp")])).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await row()).toBeNull();

        harness.close();
        harness = lunoraTest(schema as never);
        await harness.run(async (ctx: any) => await beginAccountMove(ctx, USER, "merging", Date.now()));
        await expect(send([entry("A", "https://a.example.com/mcp")])).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await row()).toBeNull();

        harness.close();
        harness = lunoraTest(schema as never);
        session.current = { ...(session.current as object), impersonatedBy: "admin-1" };
        await expect(send([entry("A", "https://a.example.com/mcp")])).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await row()).toBeNull();
    });

    it.each(["extension", "impersonating"] as const)("refuses an import from a sign-in not the owner's own (%s), writing nothing", async (kind) => {
        const caller = await signedInNotOwn(harness, USER, kind);

        await expect(caller.mutation(importMcpServers as never, { servers: [entry("A", "https://a.example.com/mcp")] } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "MCP servers cannot be imported while impersonating or from a browser extension",
        });
        expect(await row()).toBeNull();
    });

    it("never answers or logs a name or an address, and the stored row holds no canary", async () => {
        const key = canary("k");
        const name = `Name${canary("n")}`;
        const calls = {
            console: ["debug", "error", "info", "log", "warn"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {})),
            event: vi.fn(),
        };

        const { results } = await as().run(async (ctx: any) => {
            ctx.log.event = calls.event;

            return await ctx.runMutation(importMcpServers, {
                servers: [
                    entry(name, `https://good.example.com/mcp?key=${key}`),
                    entry("Path", `https://good.example.com/mcp/${key}`),
                    entry("Host", `https://${key}.example.com/mcp`),
                    entry("Info", `https://u:${key}@good.example.com/mcp`),
                    entry(name, "https://fine.example.com/mcp"),
                ],
            });
        });

        const seen = JSON.stringify([results, calls.event.mock.calls, calls.console.map((spy) => spy.mock.calls)]);

        expect(seen).not.toContain(key);
        expect(seen).not.toContain("good.example.com");
        expect(seen).not.toContain("fine.example.com");
        expect(seen).not.toContain(name);
        expect(calls.event).toHaveBeenCalledExactlyOnceWith("auth.import_mcp_servers", { skipped: 4, written: 1 });
        expect(JSON.stringify(await row())).not.toContain(key);
    });
});
