/**
 * A secret the agent hands to the person, from the file in its sandbox to the owner's screen: who can read it, for how long, and
 * that the value is nowhere on the way but in its own ciphertext.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
const SIGNING = "s".repeat(40);

vi.stubEnv("AGENT_SENDS_SECRETS", "true");
vi.stubEnv("STORAGE_SIGNING_SECRET", SIGNING);
vi.stubEnv("E2B_API_KEY", "test-key");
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

const VALUE = ["made", "in", "the", "sandbox", "0123456789"].join("-");
const FILE = "/tmp/db-password";
const files = vi.hoisted(() => new Map<string, string>());

vi.mock("e2b", () => {
    class FileNotFoundError extends Error {
        public override name = "FileNotFoundError";
    }

    const sandbox = {
        files: {
            getInfo: async (path: string) => {
                const text = files.get(path);

                if (text === undefined) {
                    throw new FileNotFoundError("no such file");
                }

                return { path, size: text.length, type: "file" };
            },
            read: async (path: string) => new TextEncoder().encode(files.get(path) ?? ""),
            remove: async (path: string) => {
                files.delete(path);
            },
        },
        sandboxId: "sbx-1",
    };

    return { Sandbox: { connect: async () => sandbox, create: async () => sandbox } };
});

const { default: schema } = await import("../schema");
const { mintUnlockProof, newPasscodeEpoch } = await import("../lib/thread-lock");
const { deleteSentSecret, getSentSecret, revealSentSecret, storeSentSecret, sweepSentSecrets } = await import("./sent-secrets");
const { sendSecretFile } = await import("./tools/sandbox-node");
const { eraseThreadPinsAndRoutesBatch } = await import("./gdpr");
const { SENT_SECRET_TTL_MS, SENT_SECRETS_MAX } = await import("./tools/send-secret-constants");

const OWNER = "user-owner";
const OTHER = "user-other";
const FORBIDDEN = /FORBIDDEN|impersonating/iu;
const REFUSED = /NOT_FOUND|FORBIDDEN/u;
const LOCKED = /LOCKED|FORBIDDEN/u;
const GONE = { data: { code: "SENT_SECRET_GONE" } };

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const sessions = new Map<string, string>();

const signIn = async (userId: string, extra: Record<string, unknown> = {}) => {
    const sessionId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", { createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, token: `token-${userId}`, updatedAt: 1, userId, ...extra }),
    )) as string;

    sessions.set(userId, sessionId);

    return sessionId;
};

const as = (userId: string, identity?: Record<string, unknown>) =>
    harness.withIdentity({ ...(identity ?? { sessionId: sessions.get(userId) }), userId } as never);
const stored = async () => (await harness.run(async (ctx: any) => await ctx.db.query("sentSecrets").collect())) as Record<string, any>[];
const patch = async (id: string, fields: Record<string, unknown>) =>
    await harness.run(async (ctx: any) => await ctx.db.patch("sentSecrets", id as never, fields));

/** Internal functions run from another one, as in production. */
const callAction = async (action: unknown, args: Record<string, unknown>) => await harness.action(async (ctx: any) => await ctx.runAction(action, args));
const callMutation = async (mutation: unknown, args: Record<string, unknown>) => await harness.run(async (ctx: any) => await ctx.runMutation(mutation, args));

const send = async (args: Record<string, unknown> = {}) =>
    (await callAction(sendSecretFile, { label: "Password of the staging database", path: FILE, threadId, toolCallId: "call-1", userId: OWNER, ...args })) as {
        expiresAt?: number;
        id?: string;
        message?: string;
        status: string;
    };
const sent = async (): Promise<string> => {
    const { id } = await send();

    return id ?? "";
};
const only = async (): Promise<Record<string, any>> => {
    const [row] = await stored();

    return row ?? {};
};
const reveal = async (id: string, userId = OWNER, thread = threadId) =>
    (await as(userId).action(revealSentSecret as never, { id, threadId: thread } as never)) as { value: string };
const look = async (id: string, userId = OWNER) => await as(userId).query(getSentSecret as never, { id, threadId } as never);

beforeAll(async () => {
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "chat_sent_secrets", await import("./sent-secrets"));
    registerModule(registry, "sandbox_cleanup", await import("../sandbox/cleanup"));
    registerModule(registry, "sandbox_functions", await import("../sandbox/functions"));
}, 60_000);

beforeEach(async () => {
    queued.length = 0;
    session.impersonatedBy = undefined;
    sessions.clear();
    files.clear();
    files.set(FILE, `${VALUE}\n`);
    harness = lunoraTest(schema as never);
    await signIn(OWNER);
    await signIn(OTHER);
    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER }))) as string;
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

describe("sending a file", () => {
    it("keeps the value as ciphertext only, answers with a receipt, and deletes the file", async () => {
        const spies = (["debug", "error", "info", "log", "warn"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
        const receipt = await send({ note: "Goes in the .env of the API" });
        const row = await only();

        expect(receipt).toStrictEqual({ expiresAt: row?.expiresAt, id: row?._id, status: "sent" });
        expect(row).toMatchObject({ label: "Password of the staging database", note: "Goes in the .env of the API", threadId, userId: OWNER });
        expect(row.expiresAt).toBe(row.createdAt + SENT_SECRET_TTL_MS);
        expect(files.has(FILE)).toBe(false);

        for (const seen of [receipt, row, queued, ...spies.map((spy) => spy.mock.calls)]) {
            expect(JSON.stringify(seen)).not.toContain(VALUE);
        }

        for (const table of ["messages", "sandboxActions", "sandboxSessions"]) {
            const found = await harness.run(async (ctx: any) => await ctx.db.query(table).collect()).catch(() => []);

            expect(JSON.stringify(found)).not.toContain(VALUE);
        }
    });

    it("is one secret when the same call is delivered again", async () => {
        const first = await send();

        // Gone by now, as in production: the first delivery deleted it.
        expect(files.has(FILE)).toBe(false);
        expect(await send()).toStrictEqual(first);

        files.set(FILE, "another value");

        expect(await send()).toStrictEqual(first);
        expect(await stored()).toHaveLength(1);
        expect(await reveal(first.id ?? "")).toStrictEqual({ value: VALUE });
    });

    it("sends nothing, and keeps the file, when there is no such file or its label gives the secret away", async () => {
        expect(await send({ path: "/tmp/other" })).toMatchObject({ status: "not_sent" });
        expect(await send({ label: `Password: ${VALUE}` })).toMatchObject({ status: "not_sent" });
        expect(await stored()).toHaveLength(0);
        expect(files.has(FILE)).toBe(true);
    });

    it("stops at the most secrets one person has waiting, and counts none that is gone", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < SENT_SECRETS_MAX; index += 1) {
                await ctx.db.insert("sentSecrets", {
                    createdAt: 1,
                    encryptedValue: "x",
                    expiresAt: Number.MAX_SAFE_INTEGER,
                    label: "L",
                    threadId,
                    toolCallId: `old-${String(index)}`,
                    userId: OWNER,
                });
            }
        });

        expect(await send()).toMatchObject({ status: "not_sent" });
        expect(files.has(FILE)).toBe(true);

        const [row] = await stored();

        await patch(row?._id, { expiresAt: 1 });

        expect(await send()).toMatchObject({ status: "sent" });
    });

    it("reads nothing for a chat that is not the user's", async () => {
        expect(await send({ userId: OTHER })).toMatchObject({ status: "not_sent" });
        expect(files.has(FILE)).toBe(true);

        await expect(callMutation(storeSentSecret, { encryptedValue: "x", label: "L", threadId, toolCallId: "c", userId: OTHER })).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
    });
});

describe("reading it", () => {
    it("gives the owner the exact value as often as they ask, and remembers when they first did", async () => {
        const id = await sent();

        expect(await look(id)).toMatchObject({ status: "ready" });
        expect(await reveal(id)).toStrictEqual({ value: VALUE });

        const [first] = await stored();

        expect(first?.revealedAt).toEqual(expect.any(Number));
        expect(await reveal(id)).toStrictEqual({ value: VALUE });
        expect(await only()).toMatchObject({ revealedAt: first?.revealedAt });
        expect(JSON.stringify(await look(id))).not.toContain(VALUE);
    });

    it("gives nothing to anyone else, a person the chat is shared with included", async () => {
        const id = await sent();

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "admin", threadId, userId: OTHER }),
        );

        await expect(reveal(id, OTHER)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(look(id, OTHER)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(OTHER).mutation(deleteSentSecret as never, { id, threadId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(harness.action(revealSentSecret as never, { id, threadId } as never)).rejects.toMatchObject({
            code: "UNAUTHORIZED",
            message: "Please sign in to continue",
        });
        expect(await only()).toMatchObject({ encryptedValue: expect.any(String) });
    });

    it("answers an id of another chat of the owner's as one that does not exist", async () => {
        const id = await sent();
        const second = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "U", userId: OWNER }))) as string;

        await expect(reveal(id, OWNER, second)).rejects.toMatchObject(GONE);
    });

    it.each([
        [
            "an admin acting as the owner",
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
            "an expired sign-in",
            async () => {
                return { sessionId: await signIn(OWNER, { expiresAt: 1 }) };
            },
        ],
        [
            "another person's sign-in",
            async () => {
                return { sessionId: sessions.get(OTHER) };
            },
        ],
        [
            "a caller who names no sign-in",
            async () => {
                return {};
            },
        ],
    ])("refuses %s", async (_name, arrange) => {
        const id = await sent();

        await expect(as(OWNER, await arrange()).action(revealSentSecret as never, { id, threadId } as never)).rejects.toThrow(FORBIDDEN);
        expect(await only()).not.toHaveProperty("revealedAt");
    });

    it("is an action, whose result the runtime does not keep as it keeps a mutation's", () => {
        expect((revealSentSecret as unknown as { kind?: string; type?: string }).kind ?? (revealSentSecret as unknown as { type?: string }).type).toBe(
            "action",
        );
    });

    it("lets nobody else's sign-in delete it", async () => {
        const id = await sent();
        const impersonated = { sessionId: await signIn(OWNER, { impersonatedBy: "admin-1" }) };

        await expect(as(OWNER, impersonated).mutation(deleteSentSecret as never, { id, threadId } as never)).rejects.toThrow(FORBIDDEN);

        const extension = { grantSessionId: await signIn(OWNER, { clientGrant: "extension" }) };

        await expect(as(OWNER, extension).mutation(deleteSentSecret as never, { id, threadId } as never)).rejects.toThrow(FORBIDDEN);
        expect(await only()).toMatchObject({ encryptedValue: expect.any(String) });
    });

    it("needs the passcode's proof while the chat is locked", async () => {
        const id = await sent();
        const epoch = newPasscodeEpoch();

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadPasscodes", {
                createdAt: Date.now(),
                epoch,
                failedAttempts: 0,
                passcodeHash: "x",
                threadId,
                updatedAt: Date.now(),
                userId: OWNER,
            });
            await ctx.db.patch("threads", threadId as never, { locked: true, lockedAt: 1 });
        });

        await expect(reveal(id)).rejects.toMatchObject({ code: expect.stringMatching(LOCKED) });

        const { proof } = await mintUnlockProof({ epoch, threadId, userId: OWNER }, SIGNING, Date.now());

        expect(await as(OWNER).action(revealSentSecret as never, { id, threadId, unlockProof: proof } as never)).toStrictEqual({ value: VALUE });
    });

    it("stays readable for its owner in a trashed chat, for as long as it has", async () => {
        const id = await sent();

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId as never, { deleted: true, deletedAt: 1 }));

        expect(await reveal(id)).toStrictEqual({ value: VALUE });
        await expect(reveal(id, OTHER)).rejects.toMatchObject({ code: expect.stringMatching(REFUSED) });
    });

    it("is over after 24 hours, and once it was deleted", async () => {
        const id = await sent();

        await patch(id, { expiresAt: 1 });

        await expect(reveal(id)).rejects.toMatchObject(GONE);
        expect(await look(id)).toMatchObject({ status: "expired" });

        await patch(id, { expiresAt: Number.MAX_SAFE_INTEGER });
        await as(OWNER).mutation(deleteSentSecret as never, { id, threadId } as never);

        await expect(reveal(id)).rejects.toMatchObject(GONE);
        expect(await look(id)).toMatchObject({ status: "deleted" });
        expect(await only()).not.toHaveProperty("encryptedValue");
        // A second delete finds it gone, which is what was asked for.
        await as(OWNER).mutation(deleteSentSecret as never, { id, threadId } as never);
    });
});

describe("what is left of it", () => {
    it("goes with the sweep once it expired, and with the chat", async () => {
        const id = await sent();

        await callMutation(sweepSentSecrets, {});
        expect(await stored()).toHaveLength(1);

        await patch(id, { expiresAt: 1 });
        await callMutation(sweepSentSecrets, {});
        expect(await stored()).toHaveLength(0);

        files.set(FILE, VALUE);
        await send({ toolCallId: "call-2" });
        await harness.run(async (ctx: any) => await eraseThreadPinsAndRoutesBatch(ctx, threadId as never));
        expect(await stored()).toHaveLength(0);
    });
});
