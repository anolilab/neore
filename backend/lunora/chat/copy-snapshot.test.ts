/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * "Make my own copy" of a snapshot link (`copy-shared-chat.ts#copySnapshot`): who may copy, that the copy is made from the FROZEN body
 * and never from the live chat, that every way a link is not live answers alike, and that nothing of the snapshot's rows is touched.
 * The shard hops (`callOnShard`) run against the harness's one database, so owner resolution, the refusal codes and the claim are
 * proven here, the hop between two real shards is not.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { ADMIN, asText, createSnapshotKit, LEAKED_KEY, MEMBER, NOW, ORG, OWNER, STRANGER } from "../../test/snapshot-test-kit";

const registry = vi.hoisted(() => new Map<string, unknown>());
const shard = vi.hoisted(() => {
    return { harness: undefined as unknown as { run: (body: (ctx: any) => Promise<unknown>) => Promise<unknown> } };
});
const guard = vi.hoisted(() => {
    return { keys: [] as string[], refuse: false };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { kind?: string }, args: never) =>
            await shard.harness.run(async (ctx: any) =>
                reference.kind === "mutation" ? await ctx.runMutation(reference, args) : await ctx.runQuery(reference, args),
            ),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, impersonatedBy: state.by, isAdmin: false, name: userId, userId }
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

// Records the limit each call is counted against, and refuses on demand like the real guard does for a caller over their limit.
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async (context: { rateLimitKey?: string }) => {
            guard.keys.push(context.rateLimitKey ?? "");

            if (guard.refuse) {
                throw new Error("rate limited");
            }
        },
    };
});

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const copies = await import("./copy-shared-chat");
const { eraseChatSnapshotsBatch } = await import("./gdpr");
const { softDeleteThread } = await import("../agent/threads");
const { COPY_FILE_PLACEHOLDER, COPY_MAX_BYTES } = await import("./lib/shared-chat-copy");
const { hashSnapshotToken } = await import("./lib/snapshot-store");
const { COPY_REFUSAL_CODES } = await import("./lib/shared-chat-copy-codes");
const { ONE_DAY_MS: DAY_MS } = await import("../lib/constants");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { addMember, addMessage, as, create, rows, seedChat } = createSnapshotKit({ harness: () => harness, snapshots, threadId: () => threadId });

const NOT_FOUND = { data: { code: COPY_REFUSAL_CODES["not-found"] } };

beforeAll(async () => {
    registerModule(registry, "chat_snapshots", snapshots);
    registerModule(registry, "chat_copy_shared_chat", copies);
}, 60_000);

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "p".repeat(40);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    shard.harness = harness as never;
    guard.keys = [];
    guard.refuse = false;
    threadId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("threads", {
                customSystemPrompt: "OWNER SYSTEM PROMPT",
                mode: "text",
                model: "openai/gpt-5",
                projectId: "project-of-owner",
                status: "active",
                title: "Keys",
                userId: OWNER,
            }),
    )) as string;
});

afterEach(() => {
    impersonation.by = undefined;
    vi.useRealTimers();
    harness.close();
});

const copyAs = async (userId: string, token: string): Promise<{ threadId: string }> =>
    (await as(userId).action(copies.copySnapshot as never, { token } as never)) as { threadId: string };

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;

const copyRows = async (copyId: string): Promise<any[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.messages.findMany({ where: { threadId: copyId } });

        return page.toSorted((a: any, b: any) => a.order - b.order || a.stepOrder - b.stepOrder);
    });

const copyTexts = async (copyId: string): Promise<string[]> => (await copyRows(copyId)).map((row) => row.text);

const allThreads = async (): Promise<any[]> => (await rows("threads")) as any[];

/** The three snapshot tables as they are, to show a copy writes none of them. */
const snapshotTables = async () => [await rows("chatSnapshots"), await rows("chatSnapshotBodies"), await rows("chatSnapshotSlots")];

const seedTwoTurns = async () => {
    await addMessage(0, "user", [asText("question")]);
    await addMessage(1, "assistant", [asText("answer")]);
};

describe("who may copy", () => {
    it("makes a new chat of the caller's own from the frozen messages, with nothing of the owner's chat", async () => {
        await seedChat();

        const { token } = await create({ includeToolDetails: true });
        const copy = await copyAs(STRANGER, token);
        const made = (await run(async (ctx) => await ctx.db.get("threads", copy.threadId))) as Record<string, unknown>;

        expect(made).toMatchObject({ mode: "text", status: "active", title: "Keys", userId: STRANGER });
        // Nothing of the owner's chat: no model, language, prompt, project, organization or link back to it.

        for (const key of ["model", "language", "customSystemPrompt", "projectId", "organizationId", "botId", "teamId", "publicAccessToken"]) {
            expect(made).not.toHaveProperty(key);
        }

        expect(await rows("threadRelationships")).toHaveLength(0);

        const stored = await copyRows(copy.threadId);

        // The file is a placeholder line and the reply's text is redacted as the snapshot page shows it; no tool chip or detail, no source.
        expect(stored.map((row) => row.role ?? row.message.role)).toEqual(["user", "assistant"]);
        expect(stored[0].text).toBe(`what is the key?\n\n${COPY_FILE_PLACEHOLDER}`);
        expect(stored[1].text).not.toContain(LEAKED_KEY);
        expect(stored[1].text).not.toContain("webSearch");
        expect(stored[1].text).not.toContain("example.com");
        expect(JSON.stringify(stored)).not.toContain(OWNER);

        for (const row of stored) {
            expect(row).toMatchObject({ status: "success", tool: false, userId: STRANGER });
        }

        // Words the caller did not type are marked as another person's.
        expect(stored[0].message.content[0].providerOptions.neore).toMatchObject({ guestText: true, notTyped: expect.anything() });
    });

    it("counts the call against the chat-creation limit, and a limited caller makes nothing", async () => {
        await seedTwoTurns();

        const { token } = await create();

        guard.keys = [];
        await copyAs(STRANGER, token);

        expect(guard.keys).toEqual(["chat/create"]);

        const before = (await allThreads()).length;

        guard.refuse = true;
        await expect(copyAs(STRANGER, `${token}x`)).rejects.toThrow("rate limited");
        await expect(copyAs(STRANGER, token)).rejects.toThrow("rate limited");
        expect(await allThreads()).toHaveLength(before);
    });

    it("needs a signed-in user, and is refused while impersonating", async () => {
        await seedTwoTurns();

        const { token } = await create();

        await expect(harness.action(copies.copySnapshot as never, { token } as never)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

        impersonation.by = "admin-1";
        await expect(copyAs(STRANGER, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await allThreads()).toHaveLength(1);
    });

    it("sends the chat's owner to Create branch, but only while the link is live", async () => {
        await seedTwoTurns();

        const { id, token } = await create();

        await expect(copyAs(OWNER, token)).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES.own } });

        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: id } as never);
        // A dead link tells its owner nothing more than anyone else.
        await expect(copyAs(OWNER, token)).rejects.toMatchObject(NOT_FOUND);
        expect(await allThreads()).toHaveLength(1);
    });

    it("lets an admin grantee who made the link copy it: it is not their own chat", async () => {
        await seedTwoTurns();
        await run(async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }));

        const { token } = await create({}, ADMIN);
        const copy = await copyAs(ADMIN, token);

        expect(await copyTexts(copy.threadId)).toEqual(["question", "answer"]);
    });

    it("answers a link limited to an organization only for a signed-in member", async () => {
        await seedTwoTurns();
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        await addMember(OWNER);
        await addMember(MEMBER);

        const { token } = await create({ audience: "organization" });

        await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);

        const copy = await copyAs(MEMBER, token);
        const made = (await run(async (ctx) => await ctx.db.get("threads", copy.threadId))) as Record<string, unknown>;

        expect(made).toMatchObject({ userId: MEMBER });
        // The copy is in the copier's personal space, not the owner's organization.
        expect(made).not.toHaveProperty("organizationId");
    });
});

describe("a link that is not live", () => {
    it("answers one not-found for an unknown, empty or over-long token, and writes nothing", async () => {
        await seedTwoTurns();
        await create();

        for (const token of ["nope", "", "x".repeat(129)]) {
            await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);
        }

        expect(await allThreads()).toHaveLength(1);
    });

    it("refuses a revoked link, and an expired one before any sweep, with the same answer", async () => {
        await seedTwoTurns();

        const revoked = await create();
        const expiring = await create({ days: 1 });

        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: revoked.id } as never);
        await expect(copyAs(STRANGER, revoked.token)).rejects.toMatchObject(NOT_FOUND);

        await copyAs(STRANGER, expiring.token);
        vi.setSystemTime(NOW + DAY_MS + 1);
        await expect(copyAs(STRANGER, expiring.token)).rejects.toMatchObject(NOT_FOUND);
    });

    it("refuses a link whose rows the account erasure took", async () => {
        await seedTwoTurns();

        const { token } = await create();

        await run(async (ctx) => await eraseChatSnapshotsBatch(ctx, OWNER));
        await run(async (ctx) => await eraseChatSnapshotsBatch(ctx, OWNER));

        await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);
    });

    it("refuses a link whose body is already gone though its row is left (a removal part-way)", async () => {
        await seedTwoTurns();

        const { token } = await create();

        await run(async (ctx) => {
            const bodies = await ctx.db.chatSnapshotBodies.findMany({}).then((found: { page: any[] }) => found.page);

            for (const body of bodies) {
                await ctx.db.delete("chatSnapshotBodies", body._id);
            }
        });

        await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);
    });

    it("refuses once the chat is locked, though the link row and body are still there", async () => {
        await seedTwoTurns();

        const { token } = await create();

        // The lock as the read rule sees it (the lock write stamps both fields; `snapshots.test.ts` runs the real one).
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: NOW, snapshotsEndedAt: NOW + 1 }));
        vi.setSystemTime(NOW + 10);
        await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);
        expect(await rows("chatSnapshots")).toHaveLength(1);
    });

    it("refuses once the chat is trashed, though the link row and body are still there", async () => {
        await seedTwoTurns();

        const { token } = await create();

        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId } as never));
        await expect(copyAs(STRANGER, token)).rejects.toMatchObject(NOT_FOUND);
        expect(await rows("chatSnapshots")).toHaveLength(1);
    });
});

describe("what a copy holds", () => {
    it("is the frozen body: a message sent in the chat after the link was made is not in it", async () => {
        await seedTwoTurns();

        const { token } = await create();

        await addMessage(2, "user", [asText("asked after the snapshot")]);

        const copy = await copyAs(STRANGER, token);

        expect(await copyTexts(copy.threadId)).toEqual(["question", "answer"]);
    });

    it("keeps its messages when the owner edits or deletes the chat or revokes the link afterwards, and changes nothing of theirs", async () => {
        await seedTwoTurns();

        const { id, token } = await create();
        const tablesBefore = await snapshotTables();
        const copy = await copyAs(STRANGER, token);

        // No snapshot row is written, read-modify or removed by a copy: the removal order and the erasure never meet it.
        expect(await snapshotTables()).toEqual(tablesBefore);

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { title: "Renamed by the owner" });

            const { page } = await ctx.db.messages.findMany({ where: { threadId } });

            for (const message of page) {
                await ctx.db.patch("messages", message._id, { text: "edited by the owner" });
            }
        });
        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: id } as never);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId } as never));

        const made = (await run(async (ctx) => await ctx.db.get("threads", copy.threadId))) as Record<string, unknown>;

        expect(made).toMatchObject({ title: "Keys", userId: STRANGER });
        expect(made).not.toHaveProperty("deleted", true);
        expect(await copyTexts(copy.threadId)).toEqual(["question", "answer"]);
    });

    it("leaves out tool details even when the snapshot shows them, and a source", async () => {
        await seedChat();

        const { token } = await create({ includeToolDetails: true });
        const copy = await copyAs(STRANGER, token);
        const text = JSON.stringify(await copyRows(copy.threadId));

        expect(text).not.toContain("webSearch");
        expect(text).not.toContain("Bearer");
        expect(text).not.toContain("example.com");
    });

    it("answers a double click with the first copy, and makes a new one once that copy is in the trash", async () => {
        await seedTwoTurns();

        const { token } = await create();
        const first = await copyAs(STRANGER, token);
        const second = await copyAs(STRANGER, token);

        expect(second).toEqual(first);
        expect(await copyRows(first.threadId)).toHaveLength(2);
        // The claim names the link by its hash, never the owner's chat.
        const claims = (await rows("idempotencyClaims")) as { key: string; scope: string }[];
        const held = claims.filter((claim) => claim.scope === "shared-chat-copy");

        expect(held).toHaveLength(1);
        expect(held[0]?.key).toContain(`${STRANGER}:snapshot:`);
        expect(held[0]?.key).not.toContain(threadId);
        expect(held[0]?.key).not.toContain(token);

        await run(async (ctx) => await ctx.db.patch("threads", first.threadId, { deleted: true }));

        const third = await copyAs(STRANGER, token);

        expect(third.threadId).not.toBe(first.threadId);
        // Two people copying one link make two chats of their own.
        expect((await copyAs(MEMBER, token)).threadId).not.toBe(third.threadId);
    });

    it("refuses a snapshot with no turns, a group chat's, and one past the byte cap, never cutting it", async () => {
        const insertLinked = async (messages: unknown[], token: string) =>
            await run(async (ctx) => {
                const bodyId = await ctx.db.insert("chatSnapshotBodies", { createdBy: OWNER, expiresAt: NOW + DAY_MS, messages, ownerId: OWNER });

                await ctx.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: NOW,
                    createdBy: OWNER,
                    expiresAt: NOW + DAY_MS,
                    includesToolDetails: false,
                    messageCount: messages.length,
                    ownerId: OWNER,
                    threadId,
                    tokenHash: await hashSnapshotToken(token),
                });
            });
        const part = (text: string) => [{ text, type: "text" }];

        await insertLinked([], "empty-link");
        await insertLinked([{ createdAt: NOW, id: "m0", parts: [{ toolName: "webSearch", type: "tool" }], role: "assistant" }], "tool-only-link");
        await insertLinked([{ createdAt: NOW, id: "m0", parts: part("hi"), role: "assistant", speakerName: "Ada" }], "group-link");
        await insertLinked([{ createdAt: NOW, id: "m0", parts: part("x".repeat(COPY_MAX_BYTES + 1)), role: "user" }], "long-link");

        await expect(copyAs(STRANGER, "empty-link")).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES.empty } });
        await expect(copyAs(STRANGER, "tool-only-link")).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES.empty } });
        await expect(copyAs(STRANGER, "group-link")).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES.unsupported } });
        await expect(copyAs(STRANGER, "long-link")).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES["too-long"] } });
        expect(await allThreads()).toHaveLength(1);
    });
});
