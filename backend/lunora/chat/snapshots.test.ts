/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * Snapshot links, end to end on the harness: who may make one, that it is FROZEN and redacted, that expiry and revocation are decided
 * on every read with one answer for every refusal, that a chat locked or trashed afterwards stops serving it, and that erasure and the
 * sweep remove both rows. The anonymous read's owner-shard hop runs through the harness (`callOnShard` needs a Durable Object
 * namespace it lacks), which is one database for every shard.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { compareStrings } from "../lib/collections";
import { ADMIN, asText, createSnapshotKit, IMPERSONATING, LEAKED_KEY, MEMBER, NOW, ORG, OWNER, STRANGER, WRITER } from "../../test/snapshot-test-kit";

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
const { SNAPSHOT_MAX_PER_THREAD, SNAPSHOT_MAX_ROWS } = await import("./lib/snapshot");
const { ONE_DAY_MS: DAY_MS } = await import("../lib/constants");
const { REDACTED } = await import("../lib/secret-redaction");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { addMember, addMessage, as, create, draftOf, insertLink, read, rows, seedChat } = createSnapshotKit({
    harness: () => harness,
    snapshots,
    threadId: () => threadId,
});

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
        ["locked", { lockedAt: NOW }, { code: "FORBIDDEN", message: "Admin access required to share a snapshot of this chat" }],
        ["trashed", { deleted: true, deletedAt: NOW }, { code: "BAD_REQUEST", message: "This chat cannot be shared." }],
        ["temporary", { isTemporary: true }, { code: "BAD_REQUEST", message: "This chat cannot be shared." }],
        ["host-run", { runner: "host" }, { code: "BAD_REQUEST", message: "A coding-agent thread runs on your computer and cannot be shared as a snapshot." }],
    ])("is refused on a %s chat", async (_label, patch, refusal) => {
        await seedChat();
        // Reviewed while the chat was still shareable, so only the state check can refuse the create.
        const { digest } = await draftOf();

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, patch));

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject(refusal);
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

    it("names the chat only to its own owner, signed in, and only while the link is live", async () => {
        await seedChat();
        const { id, token } = await create();

        expect(((await read(token, OWNER)) as { ownThreadId?: string }).ownThreadId).toBe(threadId);
        // Anyone else, and a reader with no session, are told nothing of whose chat it is.
        expect(await read(token, STRANGER)).not.toHaveProperty("ownThreadId");
        expect(await read(token)).not.toHaveProperty("ownThreadId");

        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: id } as never);
        // A dead link answers its owner as it answers anyone.
        expect(await read(token, OWNER)).toBeNull();
    });

    it("reads a masked row of a shared chat as the label, never as the placeholder or the term, in the review and in the frozen copy", async () => {
        await addMessage(0, "user", [asText("write to ⟦N0a1b2c3d⟧")], { maskOwner: OWNER });
        await addMessage(1, "assistant", [asText("Dear ⟦N0a1b2c3d⟧, hello")], { maskOwner: OWNER });

        const draft = await draftOf();
        const { token } = await create();
        const page = (await read(token))!;

        for (const messages of [draft.messages, page.messages]) {
            const everything = JSON.stringify(messages);

            expect(everything).toContain("write to [sensitive term]");
            expect(everything).toContain("Dear [sensitive term], hello");
            expect(everything).not.toContain("0a1b2c3d");
        }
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

    it("records the making and the revoking in the sharing history: who, which chat, never the token or its hash", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );

        // A refused create writes no link and no row.
        await expect(create({}, STRANGER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Admin access required to share a snapshot of this chat" });
        expect(await rows("sharingEvents")).toHaveLength(0);

        const made = await create({}, ADMIN);

        await as(OWNER).mutation(snapshots.revokeSnapshot as never, { snapshotId: made.id } as never);

        const history = (await rows("sharingEvents")) as { actorId: string; itemId: string; kind: string; ownerId: string }[];

        expect(history.map((row) => row.kind).toSorted(compareStrings)).toEqual(["thread.snapshot_created", "thread.snapshot_revoked"]);
        expect(history.find((row) => row.kind === "thread.snapshot_created")).toMatchObject({ actorId: ADMIN, itemId: threadId, ownerId: OWNER });
        expect(history.find((row) => row.kind === "thread.snapshot_revoked")).toMatchObject({ actorId: OWNER, itemId: threadId, ownerId: OWNER });
        expect(JSON.stringify(history)).not.toContain(made.token);
        expect(JSON.stringify(history)).not.toContain(await hashSnapshotToken(made.token));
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
                const bodyId = await ctx.db.insert("chatSnapshotBodies", {
                    createdBy: "body-maker",
                    expiresAt: NOW + 30 * DAY_MS,
                    messages: [],
                    ownerId: "body-owner",
                });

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
        for (let index = 0; index < SNAPSHOT_REMOVAL_BATCH + 3; index += 1) {
            await insertLink({ createdAt: NOW - 1000, createdBy: OWNER, expiresAt: 1, ownerId: OWNER, tokenHash: `old-${String(index)}` });
        }

        vi.setSystemTime(NOW + 1000);

        const fresh = await create();

        await runEndJob({ endedAt: NOW, threadId });

        const [next] = endJobs();

        expect(next?.args).toEqual({ endedAt: NOW, threadId });
        // The page took a batch of the old links: the rest of them and the new one are left.
        expect(await rows("chatSnapshots")).toHaveLength(4);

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

    it("names the organization the review was made for, and refuses a create once the chat has moved to another one", async () => {
        const OTHER_ORG = "org-2";

        await seedChat();
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        await addMember(OWNER);

        const reviewed = await draftOf();

        expect(reviewed).toMatchObject({ canUseOrganization: true, organizationId: ORG });

        // The chat moves to another organization the owner also belongs to, after the review and before Create: the digest no longer matches.
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { organizationId: OTHER_ORG });
            await ctx.db.insert("member", { createdAt: 0, organizationId: OTHER_ORG, role: "member", userId: OWNER });
        });

        const moved = await draftOf();

        expect(moved).toMatchObject({ organizationId: OTHER_ORG });
        expect(moved.digest).not.toBe(reviewed.digest);
        await expect(
            as(OWNER).mutation(
                snapshots.createSnapshot as never,
                {
                    audience: "organization",
                    days: 7,
                    digest: reviewed.digest,
                    includeToolDetails: false,
                    threadId,
                } as never,
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);

        // Reviewed again for the organization it is in now, it is stored for that one.
        const { token } = await create({ audience: "organization" });

        expect(await read(token)).toBeNull();
        expect((await rows("chatSnapshots"))[0]).toMatchObject({ audience: "organization", organizationId: OTHER_ORG });
    });

    it("keeps the review unchanged, and the create working, while the chat stays in the organization it was reviewed in", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        await addMember(OWNER);

        const first = await draftOf();
        const second = await draftOf();

        expect(second.digest).toBe(first.digest);
        await expect(create({ audience: "organization", digest: first.digest })).resolves.toMatchObject({ token: expect.any(String) });
        expect((await rows("chatSnapshots"))[0]).toMatchObject({ organizationId: ORG });
    });

    it("does not name the organization to a grantee who is not a member of it", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { organizationId: ORG });
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN });
        });
        await addMember(OWNER);

        expect(await draftOf(ADMIN)).toEqual(expect.not.objectContaining({ organizationId: expect.anything() }));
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

describe("a body whose link was never written", () => {
    const insertBody = async (fields: { createdBy: string; expiresAt: number; ownerId: string }) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("chatSnapshotBodies", { messages: [], ...fields }));

    it("is reclaimed by the sweep once its own expiry has passed, and not before", async () => {
        await insertBody({ createdBy: OWNER, expiresAt: NOW - 1, ownerId: OWNER });
        await insertBody({ createdBy: OWNER, expiresAt: NOW + DAY_MS, ownerId: OWNER });

        await harness.run(async (ctx: any) => await ctx.runMutation(snapshots.sweepExpiredSnapshots, {}));

        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });

    it("is erased with the account that owns it or made it, and no other body is touched", async () => {
        await insertBody({ createdBy: OWNER, expiresAt: NOW + DAY_MS, ownerId: OWNER });
        await insertBody({ createdBy: ADMIN, expiresAt: NOW + DAY_MS, ownerId: OWNER });
        await insertBody({ createdBy: STRANGER, expiresAt: NOW + DAY_MS, ownerId: STRANGER });

        const first = await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER));

        // Always another call after bodies went: the one that finds none left is the one that says it is done.
        expect(first).toEqual({ hasMore: true });
        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
        expect(await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER))).toEqual({ hasMore: false });

        // The grantee who made one on someone else's chat: found by its maker.
        await insertBody({ createdBy: ADMIN, expiresAt: NOW + DAY_MS, ownerId: STRANGER });
        await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, ADMIN));

        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });
});

describe("a body whose link names another account", () => {
    it("is handed to that link's accounts by the erasure of the account it names, and deleted only when no link names it", async () => {
        const bodyId = await harness.run(
            async (ctx: any) => await ctx.db.insert("chatSnapshotBodies", { createdBy: OWNER, expiresAt: NOW + DAY_MS, messages: [], ownerId: OWNER }),
        );

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("chatSnapshots", {
                audience: "anyone",
                bodyId,
                createdAt: NOW,
                createdBy: STRANGER,
                expiresAt: NOW + DAY_MS,
                includesToolDetails: false,
                messageCount: 0,
                ownerId: STRANGER,
                threadId,
                tokenHash: "moved-link",
            });
            await ctx.db.insert("chatSnapshotBodies", { createdBy: OWNER, expiresAt: NOW + DAY_MS, messages: [], ownerId: OWNER });
        });

        await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER));
        await expect(harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER))).resolves.toEqual({ hasMore: false });

        // The body its link names stays, no longer naming the erased account; the one no link names is gone.
        expect(await rows("chatSnapshotBodies")).toEqual([expect.objectContaining({ _id: bodyId, createdBy: STRANGER, ownerId: STRANGER })]);
        expect(await rows("chatSnapshots")).toHaveLength(1);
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
                const bodyId = await ctx.db.insert("chatSnapshotBodies", {
                    createdBy: "body-maker",
                    expiresAt: NOW + 30 * DAY_MS,
                    messages: [],
                    ownerId: "body-owner",
                });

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

        expect(second).toEqual({ hasMore: true });
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);

        expect(await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER))).toEqual({ hasMore: false });
    });

    it("frees the places of the links it removes, and the maker's places no link reached, and no other maker's", async () => {
        await seedChat();

        for (let index = 0; index < 3; index += 1) {
            await insertLink({ createdAt: NOW, createdBy: OWNER, ownerId: OWNER, slot: index, tokenHash: `placed-${String(index)}` });
        }

        await harness.run(async (ctx: any) => {
            // A create that claimed a place and stopped before its link, and another maker's place.
            await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: OWNER, expiresAt: NOW + DAY_MS, slot: 9 });
            await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: STRANGER, expiresAt: NOW + DAY_MS, slot: 0 });
        });

        for (let round = 0; round < 6; round += 1) {
            const { hasMore } = (await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER))) as { hasMore: boolean };

            if (!hasMore) {
                break;
            }
        }

        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(((await rows("chatSnapshotSlots")) as { createdBy: string }[]).map((row) => row.createdBy)).toEqual([STRANGER]);
    });

    it("removes a link a grantee made on someone else's chat when the grantee is erased, and leaves the owner's other links", async () => {
        await seedChat();
        const base = { audience: "anyone", createdAt: NOW, expiresAt: NOW + DAY_MS, includesToolDetails: false, messageCount: 0, ownerId: OWNER, threadId };

        await harness.run(async (ctx: any) => {
            for (const [createdBy, tokenHash] of [
                [ADMIN, "made-by-admin"],
                [OWNER, "made-by-owner"],
            ]) {
                const bodyId = await ctx.db.insert("chatSnapshotBodies", {
                    createdBy: "body-maker",
                    expiresAt: NOW + 30 * DAY_MS,
                    messages: [],
                    ownerId: "body-owner",
                });

                await ctx.db.insert("chatSnapshots", { ...base, bodyId, createdBy, tokenHash });
            }
        });

        const result = await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, ADMIN));

        // The call that deleted links asks for another, which finds none left and looks for bodies.
        expect(result).toEqual({ hasMore: true });
        expect(await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, ADMIN))).toEqual({ hasMore: false });
        expect((await rows("chatSnapshots")) as { tokenHash: string }[]).toMatchObject([{ tokenHash: "made-by-owner" }]);
        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });
});
