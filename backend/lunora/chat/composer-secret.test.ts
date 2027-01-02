/**
 * `saveComposerSecret`: a secret the person typed in the composer goes straight to their own stored settings, the way a Settings
 * save writes it, and to nothing else (no reference, no agent, no job, no log line).
 */
import { lunoraTest } from "@lunora/testing";
import { buildRequestLogRow, maskSensitiveArgs } from "lunorash/observability";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());
const queued = vi.hoisted(() => [] as unknown[]);
const session = vi.hoisted(() => {
    return { impersonatedBy: undefined as string | undefined };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? {
                      activeOrganization: null,
                      email: `${userId}@example.com`,
                      id: userId,
                      impersonatedBy: session.impersonatedBy,
                      isAdmin: false,
                      name: userId,
                      userId,
                  }
                : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/job-queue", () => {
    return {
        enqueueJob: async (...args: unknown[]) => {
            queued.push(args);
        },
    };
});

const { default: schema } = await import("../schema");
const { saveComposerSecret } = await import("./composer-secret");
const { decryptKey, encryptKey } = await import("../lib/encryption");
const { createShardDO } = await import("../_generated/shard");
const { updateAIUserPreferences } = await import("../auth/functions");

const OWNER = "user-owner";
const OTHER = "user-other";
const FILES_URL = "https://files.example.com/mcp";
const KEY = ["sk", "-", "proj", "-", "0123456789abcdefghijklmnop"].join("");
const AMBIGUOUS = /more than one/iu;
const FORBIDDEN = /FORBIDDEN|impersonating/iu;

let harness: ReturnType<typeof lunoraTest>;

const rows = async (table: string) => await harness.run(async (ctx: any) => await ctx.db[table].findMany({}).then((found: { page: any[] }) => found.page));

const preferencesOf = async (userId: string) => ((await rows("aiUserPreferences")) as Record<string, any>[]).find((row) => row.userId === userId);

/** Each person's live sign-in, so the caller reads as the owner's own (`callerSessionNotOwn`, as `answerSecretRequest` reads it). */
const sessions = new Map<string, string>();

const signIn = async (userId: string, extra: Record<string, unknown> = {}) => {
    const sessionId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", { createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, token: `token-${userId}`, updatedAt: 1, userId, ...extra }),
    )) as string;

    sessions.set(userId, sessionId);

    return sessionId;
};

const as = (userId: string) => harness.withIdentity({ sessionId: sessions.get(userId), userId } as never);

const save = async (userId: string, args: Record<string, unknown>) => await as(userId).mutation(saveComposerSecret as never, args as never);

const addServer = async (userId: string, url = FILES_URL, extra: Record<string, unknown> = {}) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("aiUserPreferences", { mcpServers: [{ enabled: true, name: "Files", protocol: "http", url, ...extra }], userId }),
    );

beforeAll(async () => {
    registerModule(registry, "chat_composer_secret", await import("./composer-secret"));
}, 60_000);

beforeEach(async () => {
    queued.length = 0;
    session.impersonatedBy = undefined;
    sessions.clear();
    harness = lunoraTest(schema as never);
    await signIn(OWNER);
    await signIn(OTHER);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

describe("saveComposerSecret as a provider key", () => {
    it("stores the key encrypted for the caller only, keeps other providers, and creates no reference", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("aiUserPreferences", {
                    providerApiKeys: {
                        groq: { enabled: true, encryptedKey: await encryptKey("gsk-existing", "provider-keys") },
                    },
                    userId: OWNER,
                }),
        );

        await expect(save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: ` ${KEY} ` })).resolves.toStrictEqual({
            kind: "provider_key",
            provider: "openai",
        });

        const stored = (await preferencesOf(OWNER))!.providerApiKeys as Record<string, { enabled: boolean; encryptedKey: string }>;

        // Exactly as typed, its outer spaces included.
        expect(await decryptKey(stored.openai!.encryptedKey, "provider-keys")).toBe(` ${KEY} `);
        expect(stored.openai).toMatchObject({ enabled: true, keyVersion: expect.anything() });
        expect(await decryptKey(stored.groq!.encryptedKey, "provider-keys")).toBe("gsk-existing");
        expect(await preferencesOf(OTHER)).toBeUndefined();
        expect(await rows("requestedSecrets")).toHaveLength(0);
    });

    it("writes the entry shape a Settings save writes", async () => {
        await as(OWNER).mutation(updateAIUserPreferences as never, { providerApiKeys: { anthropic: { enabled: true, key: KEY } } } as never);
        await save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: KEY });

        const stored = (await preferencesOf(OWNER))!.providerApiKeys as Record<string, Record<string, unknown>>;

        const shapeOf = (entry: Record<string, unknown>) => Object.keys(entry).toSorted((a, b) => a.localeCompare(b));

        expect(shapeOf(stored.openai!)).toStrictEqual(shapeOf(stored.anthropic!));
    });

    it("refuses an unknown provider, an empty value and an over-long key, and stores nothing", async () => {
        await expect(save(OWNER, { use: { kind: "provider_key", provider: "nowhere" }, value: KEY })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: "\n" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: "k".repeat(501) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await rows("aiUserPreferences")).toHaveLength(0);
    });
});

describe("saveComposerSecret as an MCP header", () => {
    const args = (extra: Record<string, unknown> = {}) => {
        return { expectedUrl: FILES_URL, use: { header: "Authorization", kind: "mcp_header", server: "Files" }, value: `Bearer ${KEY}`, ...extra };
    };

    it("stores the header encrypted beside the server list, not in the server's own headers, and replaces a typed one", async () => {
        await addServer(OWNER, FILES_URL, {
            headers: [
                { key: "authorization", value: "typed" },
                { key: "X-Keep", value: "1" },
            ],
        });

        await expect(save(OWNER, args({ value: ` Bearer ${KEY}  \n` }))).resolves.toStrictEqual({
            header: "Authorization",
            kind: "mcp_header",
            server: "Files",
        });

        const preferences = (await preferencesOf(OWNER))!;
        const [secret] = preferences.mcpSecretHeaders as { encryptedValue: string; header: string; server: string; url: string }[];

        expect(secret).toMatchObject({ header: "Authorization", server: "Files", url: FILES_URL });
        expect(await decryptKey(secret!.encryptedValue, "mcp-headers")).toBe(` Bearer ${KEY}  `);
        expect(preferences.mcpServers[0].headers).toStrictEqual([{ key: "X-Keep", value: "1" }]);
        expect(JSON.stringify(preferences.mcpServers)).not.toContain(KEY);
        expect(await rows("requestedSecrets")).toHaveLength(0);
    });

    it("refuses a header the transport owns, a value with a line break, and a name that is not a header", async () => {
        await addServer(OWNER);

        for (const header of ["Host", "Cookie", "Proxy-Authorization", "bad header"]) {
            await expect(save(OWNER, args({ use: { header, kind: "mcp_header", server: "Files" } }))).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        await expect(save(OWNER, args({ value: "a\r\nX-Injected: 1" }))).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect((await preferencesOf(OWNER))!.mcpSecretHeaders ?? []).toHaveLength(0);
    });

    it("refuses a header value a coding agent could read off the server's answers or guess, and saves nothing", async () => {
        await addServer(OWNER);

        for (const value of ["4711", "Bearer 4711", "20270101", "x".repeat(12)]) {
            await expect(save(OWNER, args({ value })), value).rejects.toMatchObject({ code: "BAD_REQUEST", data: { code: "SECRET_HEADER_WEAK" } });
        }

        expect((await preferencesOf(OWNER))!.mcpSecretHeaders ?? []).toHaveLength(0);
    });

    it("refuses when the server has moved since the dialog opened, or no address was named", async () => {
        await addServer(OWNER, "https://moved.example.com/mcp");

        await expect(save(OWNER, args())).rejects.toMatchObject({ data: { code: "SECRET_SERVER_MOVED" } });
        await expect(save(OWNER, args({ expectedUrl: undefined }))).rejects.toMatchObject({ data: { code: "SECRET_SERVER_MOVED" } });
        expect((await preferencesOf(OWNER))!.mcpSecretHeaders ?? []).toHaveLength(0);
    });

    it("refuses a changed address with nothing saved, logged or left in the server's own headers", async () => {
        const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];

        await addServer(OWNER, FILES_URL, { headers: [{ key: "X-Keep", value: "1" }] });
        // The dialog showed the old address; the server was edited to another one before the save.
        await expect(save(OWNER, args({ expectedUrl: "https://old.example.com/mcp" }))).rejects.toMatchObject({ data: { code: "SECRET_SERVER_MOVED" } });

        const preferences = (await preferencesOf(OWNER))!;

        expect(preferences.mcpSecretHeaders ?? []).toHaveLength(0);
        expect(preferences.mcpServers[0].headers).toStrictEqual([{ key: "X-Keep", value: "1" }]);

        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
        }
    });

    it("refuses a name two saved servers share, even when the address names one of them, and saves nothing", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("aiUserPreferences", {
                    mcpServers: [
                        { enabled: true, name: "Files", protocol: "http", url: FILES_URL },
                        { enabled: true, name: "Files", protocol: "http", url: "https://other.example.com/mcp" },
                    ],
                    userId: OWNER,
                }),
        );

        await expect(save(OWNER, args())).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(AMBIGUOUS) });

        const preferences = (await preferencesOf(OWNER))!;

        expect(preferences.mcpSecretHeaders ?? []).toHaveLength(0);
        expect(JSON.stringify(preferences.mcpServers)).not.toContain("Authorization");
    });

    it("refuses a server the caller has not saved, even when another person has one of that name", async () => {
        await addServer(OTHER);

        await expect(save(OWNER, args())).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect((await preferencesOf(OTHER))!.mcpSecretHeaders ?? []).toHaveLength(0);
    });
});

describe("saveComposerSecret refusals and secrecy", () => {
    it("refuses an unsigned caller", async () => {
        await expect(
            harness.mutation(saveComposerSecret as never, { use: { kind: "provider_key", provider: "openai" }, value: KEY } as never),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Please sign in to continue" });
        expect(await rows("aiUserPreferences")).toHaveLength(0);
    });

    it("refuses an admin acting as the person, and stores nothing", async () => {
        session.impersonatedBy = "admin-1";

        await expect(save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: KEY })).rejects.toThrow(FORBIDDEN);
        expect(await rows("aiUserPreferences")).toHaveLength(0);
    });

    it.each([
        [
            "a session an admin impersonates",
            async () => {
                return { sessionId: await signIn(OWNER, { impersonatedBy: "admin-1" }) };
            },
        ],
        [
            "a browser extension's grant",
            async () => {
                return { grantSessionId: await signIn(OWNER, { clientGrant: "extension" }) };
            },
        ],
        [
            "a sign-in whose session row is gone (an ended impersonation's token)",
            async () => {
                const sessionId = sessions.get(OWNER);

                await harness.run(async (ctx: any) => await ctx.db.delete("session", sessionId));

                return { sessionId };
            },
        ],
    ])("refuses %s as strictly as a requested secret's answer does, and stores nothing", async (_name, arrange) => {
        await addServer(OWNER);

        const caller = harness.withIdentity({ ...(await arrange()), userId: OWNER } as never);
        const call = async (args: Record<string, unknown>) => await caller.mutation(saveComposerSecret as never, args as never);

        await expect(call({ use: { kind: "provider_key", provider: "openai" }, value: KEY })).rejects.toThrow(FORBIDDEN);
        await expect(call({ expectedUrl: FILES_URL, use: { header: "Authorization", kind: "mcp_header", server: "Files" }, value: KEY })).rejects.toThrow(
            FORBIDDEN,
        );

        const preferences = (await preferencesOf(OWNER))!;

        expect(preferences.mcpSecretHeaders ?? []).toHaveLength(0);
        expect(preferences.providerApiKeys ?? {}).toStrictEqual({});
    });

    it("refuses a caller who names no sign-in at all", async () => {
        await expect(
            harness
                .withIdentity({ userId: OWNER } as never)
                .mutation(saveComposerSecret as never, { use: { kind: "provider_key", provider: "openai" }, value: KEY } as never),
        ).rejects.toThrow(FORBIDDEN);
        expect(await rows("aiUserPreferences")).toHaveLength(0);
    });

    it("lets the value reach no log line, console call, job or stored row except its own ciphertext", async () => {
        const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];

        await save(OWNER, { use: { kind: "provider_key", provider: "openai" }, value: KEY });

        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
        }

        expect(JSON.stringify(queued)).not.toContain(KEY);
        expect(JSON.stringify(await rows("threads"))).not.toContain(KEY);
        expect(JSON.stringify(await rows("messages"))).not.toContain(KEY);
        expect(JSON.stringify(await rows("persistentChunks"))).not.toContain(KEY);
        expect(JSON.stringify(await preferencesOf(OWNER))).not.toContain(KEY);
    });

    it("keeps a header value out of every log line, job and stored row except its own ciphertext", async () => {
        const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];

        await addServer(OWNER);
        await save(OWNER, { expectedUrl: FILES_URL, use: { header: "Authorization", kind: "mcp_header", server: "Files" }, value: `Bearer ${KEY}` });

        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
        }

        expect(JSON.stringify(queued)).not.toContain(KEY);
        expect(JSON.stringify((await preferencesOf(OWNER))!.mcpServers)).not.toContain(KEY);
        expect(JSON.stringify(await rows("documentHistory"))).not.toContain(KEY);
        expect(JSON.stringify(await rows("requestedSecrets"))).not.toContain(KEY);
    });

    it("is registered with `value` as a sensitive argument, so the request log holds a mask in its place", () => {
        const prototype = createShardDO().prototype as unknown as { sensitiveArgNames: (path: string) => ReadonlySet<string> };
        const names = prototype.sensitiveArgNames.call({}, "chat_composer_secret:saveComposerSecret");

        expect(names).toEqual(new Set(["value"]));

        const redactedArgs = maskSensitiveArgs({ use: { kind: "provider_key", provider: "openai" }, value: KEY }, names);

        expect(
            JSON.stringify(
                buildRequestLogRow({
                    cacheHit: false,
                    durationMs: 1,
                    functionPath: "chat_composer_secret:saveComposerSecret",
                    outcome: "ok",
                    redactedArgs,
                    shardKey: "shard-1",
                    tablesRead: [],
                    tablesWritten: [],
                    traceId: "t",
                    ts: 1,
                    userId: OWNER,
                } as never),
            ),
        ).not.toContain(KEY);
    });
});
