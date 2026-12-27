/**
 * What a person wrote in other people's chats after their account goes: the words stay, and nothing that points to the person does.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { runInShard } from "../lib/shard-context";
import { recordPendingToolApprovals } from "../chat/tool-permissions";
import schema from "../schema";
import { saveEditedSiblingHandler } from "./branches";
import { withConnectorStates } from "./connector-state-shape";
import { revokeThreadGrantsPage } from "./sharing";
import { pseudonymiseAuthorBatch, pseudonymiseAuthorOnOwnerShards, pseudonymiseGoneAuthors, sweepGoneAuthors } from "./deleted-authors";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_deleted_authors", await import("./deleted-authors"));
    registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
});

const shards = vi.hoisted(() => {
    return { called: [] as string[] };
});

/** The harness is one database, so a call on another shard is one here; the shards asked for are what tells them apart. */
vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: unknown, args: Record<string, unknown>, { shardKey }: { shardKey: string }) => {
            shards.called.push(shardKey);

            return await run(async (ctx) => await ctx.runMutation(reference, args));
        },
    };
});

const GUEST = "guest-of-writer";
const DELETED = "deleted-user";
const NAMES = /Real Name|writer@example\.com/u;

let harness: ReturnType<typeof lunoraTest>;
let OWNER: string;
let WRITER: string;
let OTHER: string;
let threadId: string;

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(callback as never)) as T;

const insertUser = async (name: string): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name: "Real Name", updatedAt: 0 }));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    shards.called = [];
    OWNER = await insertUser("owner");
    WRITER = await insertUser("writer");
    OTHER = await insertUser("other");
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Plan", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

const say = async (userId: string | undefined, text: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: text, role: "user" },
                order: 1,
                status: "success",
                stepOrder: 0,
                text,
                threadId,
                tool: false,
                ...(userId !== undefined && { userId }),
                ...fields,
            }),
    );

const messages = async (): Promise<Record<string, any>[]> => await run(async (ctx) => await ctx.db.query("messages").collect());

const authorsOfMessages = async (): Promise<string[]> => {
    const rows = await messages();

    return rows.map((row) => row.userId);
};

const messageById = async (id: unknown): Promise<Record<string, any> | undefined> => {
    const rows = await messages();

    return rows.find((row) => row._id === id);
};

const joined = async (fields: Record<string, unknown>): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threadInvites", {
                expiresAt: 1,
                invitedBy: OWNER,
                invitedEmail: "writer@example.com",
                inviteToken: `t-${String(Math.random())}`,
                ownerId: OWNER,
                permission: "write",
                status: "accepted",
                threadId,
                ...fields,
            }),
    );

const drainBatch = async (userId: string): Promise<void> => {
    for (let round = 0; round < 50; round += 1) {
        const { hasMore } = await run(async (ctx) => await pseudonymiseAuthorBatch(ctx, userId, OWNER));

        if (!hasMore) {
            return;
        }
    }

    throw new Error("still had rows after 50 batches");
};

describe("a deleted person's messages in somebody else's chat", () => {
    it("keep their words and lose everything that points to the person, and other people's stay as they are", async () => {
        const original = await say(WRITER, "I wrote this", {
            maskOwner: WRITER,
            providerMetadata: withConnectorStates({ neoreMedia: { model: "m", runBy: WRITER } }, [{ kind: "signed_out", name: "Private CRM", slug: "crm" }]),
            retrievedMemories: [{ memoryId: "memory-of-writer", score: 1 }],
            typedText: "I wrote this",
        });

        await say(OWNER, "mine", { order: 2 });
        await say(OTHER, "another's", { order: 3, typedText: "another's" });
        await say(undefined, "an old row", { order: 4 });
        // The owner's edit of that masked prompt: the owner's row, with the writer's mask.
        await run(
            async (ctx) =>
                await saveEditedSiblingHandler(ctx, {
                    message: { content: "I wrote this, edited", role: "user" },
                    originalMessageId: original as never,
                    userId: OWNER,
                }),
        );

        const sent = await messages();

        expect(sent.at(-1)).toMatchObject({ maskOwner: WRITER, userId: OWNER });

        await drainBatch(WRITER);

        const rows = await messages();

        expect(rows.map((row) => [row.text, row.userId, row.maskOwner])).toStrictEqual([
            ["I wrote this", DELETED, DELETED],
            ["mine", OWNER, undefined],
            ["another's", OTHER, undefined],
            ["an old row", undefined, undefined],
            ["I wrote this, edited", OWNER, DELETED],
        ]);
        expect(rows[0]).not.toHaveProperty("typedText");
        expect(rows[0]).not.toHaveProperty("retrievedMemories");
        expect(rows[0]!.message).toStrictEqual({ content: "I wrote this", role: "user" });
        expect(rows[2]).toHaveProperty("typedText", "another's");

        const stored = JSON.stringify(rows);

        expect(stored).not.toContain(WRITER);
        expect(stored).not.toContain("Private CRM");
        expect(stored).not.toMatch(NAMES);
    });

    it("are all reached, also in a copy of the chat, whatever their number", async () => {
        const copy = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));

        for (let order = 0; order < 30; order += 1) {
            await say(WRITER, `m${String(order)}`, { order, ...(order % 2 === 0 && { threadId: copy }) });
        }

        await drainBatch(WRITER);

        const rows = await messages();

        expect(rows).toHaveLength(30);
        expect(new Set(rows.map((row) => row.userId))).toStrictEqual(new Set([DELETED]));
    });

    it("take what their replies made in the chat along the same way, and what their runs left there goes", async () => {
        await run(async (ctx) => {
            const documentId = await ctx.db.insert("documents", { content: "draft", kind: "text", threadId, title: "Draft", userId: WRITER, version: 1 });

            await ctx.db.insert("documentVersions", { content: "older", createdAt: 1, documentId, userId: WRITER, version: 0 });
            await ctx.db.insert("presentations", { createdAt: 1, name: "Deck", threadId, title: "Deck", updatedAt: 1, userId: WRITER });
            await ctx.db.insert("threadVariables", { threadId, updatedAt: 1, userId: WRITER, variables: [{ name: "client", value: "typed" }] });
        });
        // As the paused run records it, for the chat's owner to answer.
        await run(
            async (ctx) =>
                await ctx.runMutation(recordPendingToolApprovals, {
                    approvalIds: ["a"],
                    awaitingInput: "approval",
                    config: {
                        autoMediaEnrichment: false,
                        mcpServerNames: [],
                        model: "m",
                        researchDepth: "speed",
                        searchMode: "off",
                        shouldAutoContinue: false,
                        startedBy: WRITER,
                        toolNames: [],
                    },
                    threadId,
                    userId: WRITER,
                }),
        );

        expect(await run(async (ctx) => await ctx.db.get("threads", threadId))).toHaveProperty("awaitingInput");

        await drainBatch(WRITER);

        const left = await run(async (ctx) => {
            const owners = async (rows: Promise<{ userId: string }[]>) => {
                const found = await rows;

                return found.map((row) => row.userId);
            };

            return {
                approvals: await ctx.db.query("toolApprovalRuns").collect(),
                documents: await owners(ctx.db.query("documents").collect()),
                presentations: await owners(ctx.db.query("presentations").collect()),
                thread: await ctx.db.get("threads", threadId),
                variables: await ctx.db.query("threadVariables").collect(),
                versions: await owners(ctx.db.query("documentVersions").collect()),
            };
        });

        expect(left).toMatchObject({ approvals: [], documents: [DELETED], presentations: [DELETED], variables: [], versions: [DELETED] });
        expect(left.thread).not.toHaveProperty("awaitingInput");
    });
});

describe("a browser and a computer a deleted person's run started in somebody else's chat", () => {
    it("become the owner's while they run, and go with their log once ended", async () => {
        await run(async (ctx) => {
            for (const status of ["active", "completed"]) {
                const browser = await ctx.db.insert("browserSessions", { startedAt: 1, status, threadId, userId: WRITER });
                const sandbox = await ctx.db.insert("sandboxSessions", { lastActivityAt: 1, startedAt: 1, status, threadId, userId: WRITER });

                await ctx.db.insert("browserActions", { action: "navigate", sessionId: browser, success: 1, timestamp: 1 });
                await ctx.db.insert("sandboxActions", { action: "exec", sessionId: sandbox, success: 1, timestamp: 1 });
            }
        });

        await drainBatch(WRITER);

        const left = await run(async (ctx) => {
            return {
                browserLog: await ctx.db.query("browserActions").collect(),
                browsers: await ctx.db.query("browserSessions").collect(),
                sandboxes: await ctx.db.query("sandboxSessions").collect(),
                sandboxLog: await ctx.db.query("sandboxActions").collect(),
            };
        });

        expect(left).toMatchObject({ browsers: [{ status: "active", userId: OWNER }], sandboxes: [{ status: "active", userId: OWNER }] });
        expect(left.browserLog).toHaveLength(1);
        expect(left.sandboxLog).toHaveLength(1);
    });
});

describe("the account erasure", () => {
    /** Every page of the pass; answers whether a shard was left for a reply that is still settling. */
    const erase = async (userId: string): Promise<boolean> => {
        let cursor: string | null = null;
        let isAnySettling = false;

        for (let round = 0; round < 30; round += 1) {
            const result = (await harness.action(async (ctx: any) => await ctx.runAction(pseudonymiseAuthorOnOwnerShards, { cursor, userId }))) as {
                cursor: string | null;
                hasMore: boolean;
                isSettling: boolean;
            };

            isAnySettling ||= result.isSettling;

            if (!result.hasMore) {
                return isAnySettling;
            }

            ({ cursor } = result);
        }

        throw new Error("the erasure did not end in 30 rounds");
    };

    it("goes to every owner whose chat the person joined, also when their access is long gone, and to none of their own", async () => {
        for (let index = 0; index < 25; index += 1) {
            await joined({ acceptedAs: WRITER, acceptedBy: WRITER, ownerId: `owner-${String(index)}` });
        }

        await joined({ acceptedAs: WRITER, acceptedBy: WRITER, ownerId: WRITER });
        await joined({ acceptedAs: OTHER, acceptedBy: OTHER, ownerId: "not-theirs" });
        await say(WRITER, "still here");

        await erase(WRITER);

        expect(new Set(shards.called).size).toBe(25);
        expect(shards.called).not.toContain(WRITER);
        expect(shards.called).not.toContain("not-theirs");
        expect(await messages()).toMatchObject([{ text: "still here", userId: DELETED }]);
    });

    it("finds what a guest wrote before it became the account, and what the account wrote after", async () => {
        await joined({ acceptedAs: GUEST, acceptedBy: WRITER });
        await say(GUEST, "as a guest");
        await say(WRITER, "signed in", { order: 2 });

        await erase(WRITER);

        expect(await authorsOfMessages()).toStrictEqual([DELETED, DELETED]);
    });

    it("stops a reply of theirs that still runs there, lets it save its last words, and only then takes the person out", async () => {
        await joined({ acceptedAs: WRITER, acceptedBy: WRITER });
        const pending = await say(WRITER, "", { message: { content: "", role: "assistant" }, order: 1, status: "pending", stepOrder: 1 });

        const streamId = await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { status: "running" });

            return await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: "prompt",
                runClaimedAt: Date.now(),
                status: "streaming",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: WRITER,
            });
        });

        await expect(erase(WRITER)).resolves.toBe(true);

        // The run still finds its stream, and that it was stopped; nothing of the reply was touched.
        const stopped = await run(async (ctx) => await ctx.db.get("persistentStreams", streamId));

        expect(stopped).toMatchObject({ status: "done", userId: WRITER });
        expect(stopped.stoppedAt).toBeTypeOf("number");
        expect(await messageById(pending)).toMatchObject({ status: "pending", userId: WRITER });

        // It has saved what it owed (`finishStoppedReply` clears the mark).
        await run(async (ctx) => {
            await ctx.db.patch("persistentStreams", streamId, { stoppedAt: null });
            await ctx.db.patch("messages", pending, { status: "success", text: "last words" });
        });

        await expect(erase(WRITER)).resolves.toBe(false);

        const { streams, thread } = await run(async (ctx) => {
            return { streams: await ctx.db.query("persistentStreams").collect(), thread: await ctx.db.get("threads", threadId) };
        });

        expect(streams).toStrictEqual([]);
        expect(thread.status).not.toBe("running");
        expect(await messages()).toMatchObject([{ text: "last words", userId: DELETED }]);
    });

    it("does not wait for a stopped reply whose run died", async () => {
        await joined({ acceptedAs: WRITER, acceptedBy: WRITER });
        await run(
            async (ctx) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: 1,
                    messageId: "prompt",
                    status: "done",
                    stoppedAt: Date.now() - 10 * 60_000,
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId: WRITER,
                }),
        );

        await expect(erase(WRITER)).resolves.toBe(false);
        expect(await run(async (ctx) => await ctx.db.query("persistentStreams").collect())).toStrictEqual([]);
    });

    it("still finds the way to a copy the owner made, after the chat itself was deleted for good", async () => {
        await joined({ acceptedAs: WRITER, acceptedBy: WRITER });
        await joined({ status: "pending" });
        await joined({ status: "revoked" });

        for (let page = 0; page < 5; page += 1) {
            await run(async (ctx) => await revokeThreadGrantsPage({ ...ctx, now: Date.now() }, threadId as never, true));
        }

        const invites = await run(async (ctx) => {
            const { page } = await ctx.db.threadInvites.findMany({});

            return page;
        });

        // Who joined whose chat, with no address and no link.
        expect(invites).toMatchObject([{ acceptedBy: WRITER, invitedEmail: "", inviteToken: "", ownerId: OWNER }]);

        const copy = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));

        await say(WRITER, "in the copy", { threadId: copy });
        await erase(WRITER);

        expect(await messages()).toMatchObject([{ text: "in the copy", userId: DELETED }]);
    });
});

describe("the daily check for authors whose account is gone", () => {
    /** Jobs run already: the harness keeps them in its list. */
    const ran = new Set<string>();

    beforeEach(() => {
        ran.clear();
    });

    const check = async (): Promise<void> => {
        await runInShard(OWNER, async () => {
            await run(async (ctx) => await ctx.runMutation(sweepGoneAuthors, {}));

            for (let pass = 0; pass < 50; pass += 1) {
                const job = harness.scheduler.list().find((entry) => !ran.has(entry.id));

                if (!job) {
                    return;
                }

                ran.add(job.id);
                await run(async (ctx) => await ctx.runMutation(pseudonymiseGoneAuthors, job.args));
            }

            throw new Error("the check did not end in 50 jobs");
        });
    };

    it("takes out those deleted before, and leaves the owner, people with an account and rows it did already", async () => {
        // More authors than one job looks at.
        for (let index = 0; index < 15; index += 1) {
            await say(`gone-${String(index).padStart(2, "0")}`, `g${String(index)}`, { order: index });
        }

        await say(OWNER, "mine", { order: 20 });
        await say(OTHER, "alive", { order: 21 });
        await say(DELETED, "done before", { order: 22 });
        // Nobody's message any more, but still under the mask of one who wrote nothing else.
        await say(OTHER, "edited", { maskOwner: "gone-mask", order: 23 });

        await check();

        const settled = await messages();

        expect(settled.at(-1)).toMatchObject({ maskOwner: DELETED, userId: OTHER });

        const authors = settled.map((row) => row.userId);

        expect(authors.filter((author) => author === DELETED)).toHaveLength(16);
        expect(authors.slice(15)).toStrictEqual([OWNER, OTHER, DELETED, OTHER]);

        // Safe to repeat, and once a day: the claim holds the second one off.
        await check();

        expect(await authorsOfMessages()).toStrictEqual(authors);
    });

    it("does not call a guest gone who lives on as an account", async () => {
        await joined({ acceptedAs: GUEST, acceptedBy: WRITER });
        await run(async (ctx) => await ctx.db.insert("startClaimRoutes", { accountId: OTHER, createdAt: 1, ownerId: OWNER, userId: "guest-of-other" }));
        await say(GUEST, "as a guest");
        await say("guest-of-other", "another guest", { order: 2 });

        await check();

        expect(await authorsOfMessages()).toStrictEqual([GUEST, "guest-of-other"]);
    });
});
