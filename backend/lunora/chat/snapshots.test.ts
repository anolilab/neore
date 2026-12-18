/* eslint-disable unicorn/no-await-expression-member */
/**
 * Snapshot links, end to end on the harness: who may make one, that it is FROZEN and redacted, that expiry and revocation are decided
 * on every read with one answer for every refusal, that a chat locked or trashed afterwards stops serving it, and that erasure and the
 * sweep remove both rows. The anonymous read's owner-shard hop runs through the harness (`callOnShard` needs a Durable Object
 * namespace it lacks), which is one database for every shard.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const registry = vi.hoisted(() => new Map<string, unknown>());
const shard = vi.hoisted(() => {
    return { harness: undefined as unknown as { run: (body: (ctx: any) => Promise<unknown>) => Promise<unknown> } };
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const { eraseChatSnapshotsBatch } = await import("./gdpr");
const { enableThreadLock, removeThreadPasscode } = await import("../agent/thread-lock");
const { restoreThread, softDeleteThread } = await import("../agent/threads");
const { hashSnapshotToken, SNAPSHOT_REMOVAL_BATCH } = await import("./lib/snapshot-store");
const { DAY_MS, SNAPSHOT_MAX_PER_THREAD, SNAPSHOT_MAX_ROWS } = await import("./lib/snapshot");
const { REDACTED } = await import("../lib/secret-redaction");

const OWNER = "user-owner";
const ADMIN = "user-admin";
const WRITER = "user-writer";
const STRANGER = "user-stranger";
const MEMBER = "user-member";
const ORG = "org-1";
const IMPERSONATING = /while impersonating/u;
// Assembled at run time: a key-shaped literal in the source would trip the secret scanner.
const LEAKED_KEY = ["sk", "proj", "ab12".repeat(9)].join("-");

/** The pinned clock every test runs at, so expiry is decided by the values here and never by how long a test took. */
const NOW = Date.UTC(2026, 0, 15, 12);

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const rows = async (table: string) => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());

const addMessage = async (order: number, role: "assistant" | "tool" | "user", parts: unknown[], extra: Record<string, unknown> = {}) =>
    await harness.run(async (ctx: any) => {
        const text = parts.flatMap((part: any) => (part.type === "text" ? [part.text] : [])).join("");

        return await ctx.db.insert("messages", {
            message: { content: parts, role },
            order,
            status: "success",
            stepOrder: 0,
            text,
            threadId,
            tool: false,
            userId: role === "user" ? OWNER : undefined,
            ...extra,
        });
    });

const asText = (text: string) => {
    return { text, type: "text" };
};

/**
 * A chat with a question and a reply, in the form the rows are stored in: the reply carries a secret, two sources (one with a token
 * in its address), a file, reasoning and a tool call whose input and output hold credentials.
 */
const seedChat = async () => {
    await addMessage(0, "user", [
        asText("what is the key?"),
        { data: "storage:uploads/u/private.pdf", filename: "private.pdf", mediaType: "application/pdf", type: "file" },
    ]);
    await addMessage(1, "assistant", [
        asText(`It is ${LEAKED_KEY}, as in api_key=${LEAKED_KEY}`),
        { id: "s1", sourceType: "url", title: "Docs", type: "source", url: "https://example.com/docs" },
        { id: "s2", sourceType: "url", title: "Leaky", type: "source", url: `https://example.com/?token=${LEAKED_KEY}` },
        { data: "https://signed.example/img.png?sig=abc", mediaType: "image/png", type: "file" },
        { text: "hidden", type: "reasoning" },
        { input: { authorization: "Bearer abc", query: "key" }, toolCallId: "t1", toolName: "webSearch", type: "tool-call" },
    ]);
    await addMessage(
        1,
        "tool",
        [{ output: { type: "json", value: { found: `value ${LEAKED_KEY}` } }, toolCallId: "t1", toolName: "webSearch", type: "tool-result" }],
        { stepOrder: 1, tool: true },
    );
};

const draftOf = async (userId = OWNER, includeToolDetails = false) =>
    (await as(userId).query(snapshots.previewSnapshot as never, { includeToolDetails, threadId } as never)) as {
        canUseOrganization: boolean;
        digest: string;
        messages: { parts: { text?: string; type: string }[] }[];
    };

const create = async (overrides: Record<string, unknown> = {}, userId = OWNER) => {
    const draft = await draftOf(userId, (overrides.includeToolDetails as boolean | undefined) ?? false);

    return (await as(userId).mutation(
        snapshots.createSnapshot as never,
        { audience: "anyone", days: 7, digest: draft.digest, includeToolDetails: false, threadId, ...overrides } as never,
    )) as { expiresAt: number; id: string; token: string };
};

const read = async (token: string, viewer?: string) =>
    (await (viewer ? as(viewer) : harness).action(async (ctx: any) => await ctx.runAction(snapshots.getSnapshot, { token }))) as null | {
        audience: string;
        messages: { parts: { text?: string; type: string }[]; role: string }[];
        title?: string;
    };

const addMember = async (userId: string) =>
    await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId }));

beforeAll(async () => {
    registerModule(registry, "chat_snapshots", snapshots);
}, 60_000);

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "p".repeat(40);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    shard.harness = harness as never;
    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Keys", userId: OWNER }))) as string;
});

afterEach(() => {
    impersonation.by = undefined;
    vi.useRealTimers();
    harness.close();
});

describe("making a snapshot", () => {
    it("is for the owner and an admin grantee; a write grantee and a stranger are refused and nothing is stored", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN });
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: WRITER });
        });

        // The right digest, so only the access check can refuse the create.
        const { digest } = await draftOf();

        for (const userId of [WRITER, STRANGER]) {
            await expect(as(userId).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
            });
            await expect(
                as(userId).mutation(snapshots.createSnapshot as never, { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });
        }

        expect(await rows("chatSnapshots")).toHaveLength(0);

        await create({}, ADMIN);
        await create({}, OWNER);

        const stored = (await rows("chatSnapshots")) as { createdBy: string; ownerId: string }[];

        expect(stored.map((row) => [row.createdBy, row.ownerId]).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
            [ADMIN, OWNER],
            [OWNER, OWNER],
        ]);
    });

    it.each([
        ["locked", { lockedAt: NOW }],
        ["trashed", { deleted: true, deletedAt: NOW }],
        ["temporary", { isTemporary: true }],
        ["host-run", { runner: "host" }],
    ])("is refused on a %s chat", async (_label, patch) => {
        await seedChat();
        // Reviewed while the chat was still shareable, so only the state check can refuse the create.
        const { digest } = await draftOf();

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, patch));

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toBeDefined();
        await expect(
            as(OWNER).mutation(snapshots.createSnapshot as never, { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never),
        ).rejects.not.toMatchObject({ code: "CONFLICT" });
        expect(await rows("chatSnapshots")).toHaveLength(0);
    });

    it("is refused while impersonating, for an organization audience without an organization, and when the chat changed since the review", async () => {
        await seedChat();
        const draft = await draftOf();
        const base = { audience: "anyone", days: 7, digest: draft.digest, includeToolDetails: false, threadId };

        impersonation.by = "admin-1";
        await expect(as(OWNER).mutation(snapshots.createSnapshot as never, base as never)).rejects.toThrow(IMPERSONATING);
        impersonation.by = undefined;

        await expect(as(OWNER).mutation(snapshots.createSnapshot as never, { ...base, audience: "organization" } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_NOT_SHAREABLE" },
        });

        await addMessage(2, "user", [asText("one more")]);
        await expect(as(OWNER).mutation(snapshots.createSnapshot as never, base as never)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rows("chatSnapshots")).toHaveLength(0);
    });

    it("refuses a chat past the row cap with a clear error, and never cuts it", async () => {
        await harness.run(async (ctx: any) => {
            for (let order = 0; order <= SNAPSHOT_MAX_ROWS; order += 1) {
                await ctx.db.insert("messages", {
                    message: { content: [asText("x")], role: "user" },
                    order,
                    status: "success",
                    stepOrder: 0,
                    text: "x",
                    threadId,
                    tool: false,
                    userId: OWNER,
                });
            }
        });

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_TOO_LONG" },
        });
    });

    it("caps the live links of one chat", async () => {
        await seedChat();

        for (let index = 0; index < SNAPSHOT_MAX_PER_THREAD; index += 1) {
            await create();
        }

        await expect(create()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
    });

    it("stores only the token's hash", async () => {
        await seedChat();
        const { token } = await create();
        const [row] = (await rows("chatSnapshots")) as [{ tokenHash: string }];

        expect(row.tokenHash).toBe(await hashSnapshotToken(token));
        expect(JSON.stringify([await rows("chatSnapshots"), await rows("chatSnapshotBodies")])).not.toContain(token);
    });
});

describe("what a reader gets", () => {
    it("shows the owner the review with the digest and nothing of the chat's owner or organization", async () => {
        await seedChat();
        const draft = await draftOf();

        expect(Object.keys(draft).toSorted((a, b) => a.localeCompare(b))).toEqual(["canUseOrganization", "digest", "messages", "title"]);
    });

    it("is frozen: a message added later never appears, and the owner id, chat id and file URLs never do", async () => {
        await seedChat();
        const { token } = await create();

        await addMessage(2, "user", [asText("added after")]);
        const page = (await read(token))!;
        const everything = JSON.stringify(page);

        expect(page.messages).toHaveLength(2);
        expect(everything).not.toContain("added after");
        expect(everything).not.toContain(OWNER);
        expect(everything).not.toContain(threadId);
        expect(everything).not.toContain("storage:");
        expect(everything).not.toContain("signed.example");
        expect(everything).not.toContain("private.pdf");
        expect(page.messages[0]?.parts).toContainEqual({ mediaType: "application/pdf", type: "attachment" });
    });

    it("never freezes the text of an attached document or page: it is a placeholder, and what the person typed stays", async () => {
        await addMessage(0, "user", [
            asText("summarise these"),
            asText("[Document: contract.pdf]\n\nSECRET-CLAUSE the whole contract"),
            asText("[Attached Document]\n\nUNNAMED-BODY"),
            { providerOptions: { neore: { pageContext: { url: "https://example.com" } } }, text: "marked page body PAGE-BODY", type: "text" },
        ]);
        await addMessage(1, "assistant", [asText("[Document: x] is how a reply may open a line")]);

        const draft = await draftOf();
        const text = JSON.stringify(draft);

        expect(text).not.toContain("SECRET-CLAUSE");
        expect(text).not.toContain("UNNAMED-BODY");
        expect(text).not.toContain("PAGE-BODY");
        expect(text).not.toContain("contract.pdf");
        expect(draft.messages[0]?.parts.map((part) => part.type)).toEqual(["text", "attachment", "attachment", "attachment"]);
        expect(draft.messages[0]?.parts[0]?.text).toBe("summarise these");
        // Only a user's message carries attached text: a reply that happens to open a line with the label is its own text.
        expect(draft.messages[1]?.parts[0]?.text).toContain("is how a reply");

        const { token } = await create();

        expect(JSON.stringify(await read(token))).not.toContain("SECRET-CLAUSE");
    });

    it("redacts a credential used as a key in tool details, and marks a result cut for having too many items", async () => {
        await addMessage(0, "user", [asText("go")]);
        await addMessage(1, "assistant", [{ input: { [LEAKED_KEY]: "value", query: "q" }, toolCallId: "t1", toolName: "lookup", type: "tool-call" }]);
        await addMessage(
            1,
            "tool",
            [{ output: { type: "json", value: Array.from({ length: 101 }, (_, index) => index) }, toolCallId: "t1", toolName: "lookup", type: "tool-result" }],
            { stepOrder: 1, tool: true },
        );

        const text = JSON.stringify(await draftOf(OWNER, true));

        expect(text).not.toContain(LEAKED_KEY);
        expect(text).toContain("[cut]");
    });

    it("is redacted: secrets in text, titles and addresses, no reasoning, and tool output only when asked", async () => {
        await seedChat();
        const plain = (await read((await create()).token))!;
        const text = JSON.stringify(plain);

        expect(text).not.toContain(LEAKED_KEY);
        expect(text).toContain(REDACTED);
        expect(text).not.toContain("hidden");
        expect(text).not.toContain("Leaky");
        expect(text).toContain("https://example.com/docs");
        expect(plain.messages[1]?.parts).toContainEqual({ toolName: "webSearch", type: "tool" });

        const detailed = (await read((await create({ includeToolDetails: true })).token))!;
        const withTools = JSON.stringify(detailed);

        expect(withTools).not.toContain(LEAKED_KEY);
        expect(withTools).not.toContain("Bearer abc");
        expect(withTools).toContain("query");
    });
});

describe("expiry, revocation and the one answer", () => {
    it("refuses an expired link on every read, before any sweep, and answers as for an unknown token", async () => {
        await seedChat();
        const { token } = await create({ days: 1 });

        expect(await read(token)).not.toBeNull();

        vi.setSystemTime(NOW + DAY_MS + 1);

        expect(await read(token)).toBeNull();
        expect(await read("0".repeat(64))).toBeNull();
        expect(await rows("chatSnapshots")).toHaveLength(1);

        await harness.run(async (ctx: any) => await ctx.runMutation(snapshots.sweepExpiredSnapshots, {}));

        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);
    });

    it("revokes for the owner and for the grantee who made it, and not for anyone else", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );
        const made = await create({}, ADMIN);
        const other = await create({}, OWNER);

        await expect(as(STRANGER).mutation(snapshots.revokeSnapshot as never, { snapshotId: made.id } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(ADMIN).mutation(snapshots.revokeSnapshot as never, { snapshotId: other.id } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });

        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: made.id } as never);
        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: other.id } as never);

        expect(await read(made.token)).toBeNull();
        expect(await read(other.token)).toBeNull();
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);
    });

    it("lists the links the caller made or owns, unexpired, with no token", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );
        const { token } = await create({ days: 1 }, ADMIN);

        await create({ days: 30 }, OWNER);

        const forOwner = (await as(OWNER).query(snapshots.listSnapshots as never, {} as never)) as unknown[];

        expect(forOwner).toHaveLength(2);
        expect(await as(ADMIN).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(1);
        expect(await as(STRANGER).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(0);
        expect(JSON.stringify(forOwner)).not.toContain(token);

        vi.setSystemTime(NOW + 2 * DAY_MS);

        expect(await as(OWNER).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(1);
    });

    it("lists live links past a page of expired ones still waiting for the sweep, and counts only live ones against the caps", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 60; index += 1) {
                const bodyId = await ctx.db.insert("chatSnapshotBodies", { messages: [] });

                await ctx.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: 0,
                    createdBy: OWNER,
                    expiresAt: 1,
                    includesToolDetails: false,
                    messageCount: 0,
                    ownerId: OWNER,
                    threadId,
                    tokenHash: `expired-${String(index)}`,
                });
            }
        });

        const { token } = await create();

        expect(await as(OWNER).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(1);
        expect(await read(token)).not.toBeNull();
    });

    it("stops serving a chat that is locked or trashed afterwards, at once, and the job reclaims the rows", async () => {
        await seedChat();
        const locked = await create();

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);

        expect(await read(locked.token)).toBeNull();

        // The lock also schedules the file-link backfill for the same chat; the harness leaves the snapshot job's own path empty (a mocked reference).
        const job = harness.scheduler.list().find((entry) => entry.functionPath === "");

        expect(job).toBeDefined();
        await harness.run(async (ctx: any) => await ctx.runMutation(snapshots.endThreadSnapshots, job?.args));
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);

        const trashedThread = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T2", userId: OWNER }),
        )) as string;

        threadId = trashedThread;
        await addMessage(0, "user", [asText("hello")]);
        const { token } = await create();

        await harness.run(async (ctx: any) => await ctx.runMutation(softDeleteThread, { threadId } as never));

        expect(await read(token)).toBeNull();
    });
});

/** The snapshot removal jobs a lifecycle write scheduled: the ones carrying a cutoff (other jobs of the same write name a user or none). */
const endJobs = () =>
    harness.scheduler.list().filter((entry) => {
        const args = entry.args as { endedAt?: number; threadId?: string } | undefined;

        return args?.threadId === threadId && typeof args.endedAt === "number";
    });

const runEndJob = async (args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(snapshots.endThreadSnapshots, args));

const insertLink = async (fields: { createdAt: number; createdBy: string; expiresAt?: number; ownerId: string; tokenHash: string }, onThread = threadId) =>
    await harness.run(async (ctx: any) => {
        const bodyId = await ctx.db.insert("chatSnapshotBodies", { messages: [] });

        return await ctx.db.insert("chatSnapshots", {
            audience: "anyone",
            bodyId,
            expiresAt: NOW + 30 * DAY_MS,
            includesToolDetails: false,
            messageCount: 0,
            threadId: onThread,
            ...fields,
        });
    });

describe("links ended by a lifecycle change, whatever the job does", () => {
    it("stays dead when the passcode is removed before the removal job has run", async () => {
        await seedChat();
        const { token } = await create();

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);
        vi.setSystemTime(NOW + 1000);
        await as(OWNER).mutation(removeThreadPasscode as never, { passcode: "correct horse battery", threadId } as never);

        // The chat is shareable again and the job has not run: the old link must not open.
        expect(await read(token)).toBeNull();
        expect(endJobs()).toHaveLength(1);

        const fresh = await create();

        expect(await read(fresh.token)).not.toBeNull();
    });

    it("keeps a link made after trash, restore and a new share when the old job runs", async () => {
        await seedChat();
        const old = await create();

        await harness.run(async (ctx: any) => await ctx.runMutation(softDeleteThread, { threadId } as never));
        vi.setSystemTime(NOW + 1000);
        await harness.run(async (ctx: any) => await ctx.runMutation(restoreThread, { threadId } as never));
        vi.setSystemTime(NOW + 2000);

        const fresh = await create();

        expect(await read(old.token)).toBeNull();
        expect(await read(fresh.token)).not.toBeNull();

        const [job] = endJobs();

        expect(job).toBeDefined();
        await runEndJob(job?.args);

        expect(await read(fresh.token)).not.toBeNull();
        expect(await rows("chatSnapshots")).toHaveLength(1);
        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });

    it("carries its cutoff through every page, so a link made meanwhile is not taken by a later page", async () => {
        await seedChat();

        // More old links than one page removes (expired ones still count as rows until the job takes them).
        for (let index = 0; index < SNAPSHOT_MAX_PER_THREAD + 2; index += 1) {
            await insertLink({ createdAt: NOW - 1000, createdBy: OWNER, expiresAt: 1, ownerId: OWNER, tokenHash: `old-${String(index)}` });
        }

        vi.setSystemTime(NOW + 1000);

        const fresh = await create();

        await runEndJob({ endedAt: NOW, threadId });

        const [next] = endJobs();

        expect(next?.args).toEqual({ endedAt: NOW, threadId });
        // The page took 11 of the 12 old links: one old and the new one are left.
        expect(await rows("chatSnapshots")).toHaveLength(2);

        await runEndJob(next?.args);

        expect(await rows("chatSnapshots")).toHaveLength(1);
        expect(await read(fresh.token)).not.toBeNull();
    });
});

describe("the links a person can manage", () => {
    it("lists every link the caller owns or made, past 50, so each one stays revocable", async () => {
        const otherChat = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }),
        )) as string;

        for (let index = 0; index < 25; index += 1) {
            await insertLink({ createdAt: NOW - index, createdBy: OWNER, ownerId: OWNER, tokenHash: `own-${String(index)}` });
            await insertLink({ createdAt: NOW - index, createdBy: ADMIN, ownerId: OWNER, tokenHash: `grantee-${String(index)}` });
            await insertLink({ createdAt: NOW - index, createdBy: OWNER, ownerId: STRANGER, tokenHash: `elsewhere-${String(index)}` }, otherChat);
        }

        expect(await as(OWNER).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(75);
    });

    it("refuses a new link once the caller has made 50 live ones, whoever owns the chats", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );
        const otherChat = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }),
        )) as string;

        for (let index = 0; index < 50; index += 1) {
            await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, tokenHash: `made-${String(index)}` }, otherChat);
        }

        await expect(create({}, ADMIN)).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(await rows("chatSnapshots")).toHaveLength(50);
        await expect(create({}, OWNER)).resolves.toBeDefined();
    });
});

describe("a branched chat", () => {
    const textsOf = async () => (await draftOf()).messages.flatMap((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])));

    it("shares the path its owner is looking at, never the sibling reply", async () => {
        const prompt = await addMessage(0, "user", [asText("question")]);
        const kept = await addMessage(1, "assistant", [asText("kept reply")], { parentMessageId: prompt });

        vi.setSystemTime(NOW + 1000);
        await addMessage(1, "assistant", [asText("other reply")], { parentMessageId: prompt });
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: kept }));

        expect(await textsOf()).toEqual(["question", "kept reply"]);
    });

    it("finds the displayed leaf when the stored one no longer exists", async () => {
        const prompt = await addMessage(0, "user", [asText("question")]);

        await addMessage(1, "assistant", [asText("first reply")], { parentMessageId: prompt });
        vi.setSystemTime(NOW + 1000);
        await addMessage(1, "assistant", [asText("latest reply")], { parentMessageId: prompt });
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: "gone-leaf" }));

        expect(await textsOf()).toEqual(["question", "latest reply"]);
    });
});

describe("reading a chat whose stored rows are large", () => {
    const addToolRows = async (count: number) => {
        await addMessage(0, "user", [asText("question")]);

        for (let step = 1; step <= count; step += 1) {
            await addMessage(
                1,
                "tool",
                [{ output: { type: "text", value: "x".repeat(1_500_000) }, toolCallId: `call-${String(step)}`, toolName: "fetch", type: "tool-result" }],
                { stepOrder: step, tool: true },
            );
        }
    };

    it("answers the typed size refusal, not a read of every row, when tool output is large though the text is short", async () => {
        await addToolRows(25);

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_TOO_LONG" },
        });
    });

    it("does the same on a branched chat whose stored leaf is gone", async () => {
        await addToolRows(25);
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: "gone-leaf" }));

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_TOO_LONG" },
        });
    });
});

describe("the organization audience", () => {
    it("is for signed-in members of the chat's organization only", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        await addMember(OWNER);
        await addMember(MEMBER);

        const { token } = await create({ audience: "organization" });

        expect(await read(token)).toBeNull();
        expect(await read(token, STRANGER)).toBeNull();
        expect((await read(token, MEMBER))?.audience).toBe("organization");
        expect((await read(token, OWNER))?.audience).toBe("organization");
    });

    it("is not offered to a member grantee when the chat's owner is not a member: the link would never open", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { organizationId: ORG });
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN });
        });
        await addMember(ADMIN);

        expect(await draftOf(ADMIN)).toMatchObject({ canUseOrganization: false });
    });

    it("stops serving the members once the chat's owner has left the organization", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        const ownerMembership = await addMember(OWNER);

        await addMember(MEMBER);

        const { token } = await create({ audience: "organization" });

        expect((await read(token, MEMBER))?.audience).toBe("organization");

        await harness.run(async (ctx: any) => await ctx.db.delete("member", ownerMembership));

        expect(await read(token, MEMBER)).toBeNull();
    });
});

describe("erasure", () => {
    it("removes the links an account owns or made, both rows, a batch at a time", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );

        for (let index = 0; index < SNAPSHOT_REMOVAL_BATCH + 2; index += 1) {
            await harness.run(async (ctx: any) => {
                const bodyId = await ctx.db.insert("chatSnapshotBodies", { messages: [] });

                await ctx.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: NOW,
                    createdBy: index === 0 ? ADMIN : OWNER,
                    expiresAt: NOW + DAY_MS,
                    includesToolDetails: false,
                    messageCount: 0,
                    ownerId: OWNER,
                    threadId,
                    tokenHash: `h${index}`,
                });
            });
        }

        const first = await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER));

        expect(first).toEqual({ hasMore: true });
        expect(await rows("chatSnapshots")).toHaveLength(2);

        const second = await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER));

        expect(second).toEqual({ hasMore: false });
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);
    });

    it("removes a link a grantee made on someone else's chat when the grantee is erased, and leaves the owner's other links", async () => {
        await seedChat();
        const base = { audience: "anyone", createdAt: NOW, expiresAt: NOW + DAY_MS, includesToolDetails: false, messageCount: 0, ownerId: OWNER, threadId };

        await harness.run(async (ctx: any) => {
            for (const [createdBy, tokenHash] of [
                [ADMIN, "made-by-admin"],
                [OWNER, "made-by-owner"],
            ]) {
                const bodyId = await ctx.db.insert("chatSnapshotBodies", { messages: [] });

                await ctx.db.insert("chatSnapshots", { ...base, bodyId, createdBy, tokenHash });
            }
        });

        const result = await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, ADMIN));

        expect(result).toEqual({ hasMore: false });
        expect((await rows("chatSnapshots")) as { tokenHash: string }[]).toMatchObject([{ tokenHash: "made-by-owner" }]);
        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });
});
