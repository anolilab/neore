/** Connecting a Git server against the real schema, with a fake GitLab: only a token the server took is stored, encrypted, for its owner. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { decryptKey } from "../lib/encryption";
import schema from "../schema";
import { connectHost, listHostConnections, removeHostConnection } from "./host-connections";
import { getDevelopHost } from "./functions";
import { MAX_HOST_CONNECTIONS } from "./host-drivers";

const { registry, sessionFrom, state } = vi.hoisted(() => {
    const shared = { impersonatedBy: undefined as string | undefined };

    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, impersonatedBy: shared.impersonatedBy, userId: context.auth.userId }
                : null,
        state: shared,
    };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

beforeAll(async () => {
    registerModule(registry, "source_control_host_connections_internal", await import("./host-connections-internal"));
    registerModule(registry, "connectors_store", await import("../connectors/store"));
});

const USER = "user-a";
const OTHER = "user-b";

let harness: ReturnType<typeof lunoraTest>;
let scopes: string[];
const answerAsGitlab: typeof fetch = async (input) =>
    String(input).endsWith("/self") ? Response.json({ expires_at: null, scopes }) : Response.json({ username: "ada" });
const host = vi.fn<typeof fetch>(answerAsGitlab);

beforeEach(() => {
    harness = lunoraTest(schema as never);
    scopes = ["api"];
    state.impersonatedBy = undefined;
    host.mockReset().mockImplementation(answerAsGitlab);
    vi.stubGlobal("fetch", host);
});

afterEach(() => {
    harness.close();
    vi.unstubAllGlobals();
});

const as = (userId: string) => harness.withIdentity({ userId });
const connect = async (userId: string, address: string, token = "glpat-one"): Promise<unknown> =>
    await as(userId).action(connectHost as never, { address, kind: "gitlab", token } as never);
const list = async (userId: string): Promise<{ connections: { id: string; origin: string }[] }> =>
    (await as(userId).query(listHostConnections as never, {} as never)) as never;
const rows = async (): Promise<{ encryptedToken: string; origin: string; userId: string }[]> =>
    (await harness.run(async (ctx: any) => await ctx.db.query("sourceControlConnections").collect())) as never;

describe("connecting a Git server", () => {
    it("stores a token the server took, encrypted, and never hands it back", async () => {
        await expect(connect(USER, "gitlab.com", " glpat-one ")).resolves.toEqual({ login: "ada", status: "ok" });

        const [row] = await rows();

        expect(row?.encryptedToken).not.toContain("glpat-one");
        await expect(decryptKey(row?.encryptedToken ?? "", "source-control-tokens")).resolves.toBe("glpat-one");

        const listed = await list(USER);

        expect(listed.connections).toEqual([expect.objectContaining({ basePath: "", kind: "gitlab", login: "ada", origin: "https://gitlab.com" })]);
        expect(JSON.stringify(listed)).not.toContain(row?.encryptedToken);
    });

    it("tries an Azure DevOps token on the organization the address names, and stores it for that one", async () => {
        host.mockImplementation(async (input) =>
            String(input).includes("/connectionData")
                ? Response.json({ authenticatedUser: { id: "9bce4bd9-86a8-4a80-8f05-4e06f18769d3", properties: { Account: { $value: "ada@acme.test" } } } })
                : Response.json({ value: [] }),
        );

        await expect(
            as(USER).action(connectHost as never, { address: "https://acme.visualstudio.com/app", kind: "azure", token: "pat-one" } as never),
        ).resolves.toEqual({ login: "ada@acme.test", status: "ok" });
        expect(host.mock.calls.every(([input]) => String(input).startsWith("https://dev.azure.com/acme/"))).toBe(true);
        await expect(list(USER)).resolves.toMatchObject({ connections: [{ basePath: "/acme", kind: "azure", origin: "https://dev.azure.com" }] });
    });

    it("stores nothing for a token the server does not take", async () => {
        scopes = ["read_api"];

        await expect(connect(USER, "gitlab.com")).resolves.toEqual({ missingScopes: ["api"], status: "missing_scope" });
        await expect(rows()).resolves.toEqual([]);
    });

    it.each([
        ["https://10.0.0.8", "glpat-one", "private_address"],
        // eslint-disable-next-line unicorn/prefer-https -- plain http is the case under test
        ["http://git.example.com", "glpat-one", "not_https"],
        ["gitlab.com", "two words", "token_refused"],
    ])("sends no request for %s with %s", async (address, token, status) => {
        await expect(connect(USER, address, token)).resolves.toEqual({ status });
        expect(host).not.toHaveBeenCalled();
    });

    it("replaces the token of a server that is already connected, and keeps another folder of the same origin apart", async () => {
        await connect(USER, "https://example.com/one");
        await connect(USER, "https://example.com/one/", "glpat-two");
        await connect(USER, "https://example.com/two");

        const stored = await rows();

        expect(stored).toHaveLength(2);
        await expect(decryptKey(stored[0]?.encryptedToken ?? "", "source-control-tokens")).resolves.toBe("glpat-two");
    });

    it("stops at the limit, but still replaces a token there", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < MAX_HOST_CONNECTIONS; index += 1) {
                await ctx.db.insert("sourceControlConnections", {
                    basePath: "",
                    createdAt: 1,
                    encryptedToken: "v1:ciphertext",
                    expiresAt: null,
                    kind: "gitlab",
                    login: "ada",
                    origin: `https://git${String(index)}.example.com`,
                    updatedAt: 1,
                    userId: USER,
                });
            }
        });

        await expect(connect(USER, "https://one-more.example.com")).resolves.toEqual({ status: "limit" });
        await expect(connect(USER, "https://git0.example.com", "glpat-two")).resolves.toEqual({ login: "ada", status: "ok" });
    });
});

describe("an admin acting as the person", () => {
    it("neither connects nor removes a server", async () => {
        await connect(USER, "gitlab.com");

        const { connections } = await list(USER);

        state.impersonatedBy = "admin";

        await expect(connect(USER, "gitlab.com", "glpat-admin")).rejects.toThrow("while impersonating");
        await expect(as(USER).mutation(removeHostConnection as never, { id: connections[0]?.id } as never)).rejects.toThrow("while impersonating");
        await expect(rows()).resolves.toHaveLength(1);
    });
});

describe("removing a Git server", () => {
    it("removes the caller's own and nobody else's", async () => {
        await connect(USER, "gitlab.com");

        const { connections } = await list(USER);
        const remove = async (userId: string): Promise<unknown> =>
            await as(userId).mutation(removeHostConnection as never, { id: connections[0]?.id } as never);

        await expect(list(OTHER)).resolves.toMatchObject({ connections: [] });
        await expect(remove(OTHER)).resolves.toEqual({ ownerId: OTHER, removed: false });
        await expect(remove(USER)).resolves.toEqual({ ownerId: USER, removed: true });
        await expect(rows()).resolves.toEqual([]);
    });
});

describe("the hosts Develop offers", () => {
    it("lists the connector's host and the caller's own servers, by the address their repositories' names start with", async () => {
        await connect(USER, "gitlab.com");
        await connect(USER, "https://example.com/gitlab");
        await connect(OTHER, "https://other.example.com");

        const offered: any = await as(USER).action(getDevelopHost as never, {} as never);

        expect(offered.hosts.map((entry: any) => [entry.address, entry.connected, entry.host.label, entry.host.requestNoun])).toEqual([
            [null, false, "GitHub", "pull request"],
            ["example.com/gitlab", true, "GitLab", "merge request"],
            ["gitlab.com", true, "GitLab", "merge request"],
        ]);
        // What a client from before servers reads.
        expect(offered).toMatchObject({ connected: false, host: { connectorSlug: "github" } });
    });
});
