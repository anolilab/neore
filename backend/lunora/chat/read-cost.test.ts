/**
 * What the hot read paths cost the database: the sidebar's and thread page's
 * first-paint queries, the branch walk and the per-page attachment lookups.
 * They run on every `/chat` load and the live ones re-run whenever a write
 * touches a range they read, so their statement and row counts are pinned
 * here (`test/db-cost.ts` counts them).
 *
 * Three traps this guards, each measured before its fix:
 *
 * - Under row-level security the legacy `ctx.db.query(t).withIndex(…)` builder
 *   filtered in memory and dropped the SQL LIMIT: `take(5)` read a user's
 *   whole index range. With 600 threads `getThreadListData` read ~1,230 rows in
 *   37 statements. Fixed upstream in `@lunora/server@alpha.145`
 *   (anolilab/lunora#822); these paths use the ORM facade
 *   (`ctx.db.<table>.findMany`) or read an admitted thread's rows past the
 *   policy (`readerForAdmittedThread`) either way.
 * - An un-hinted `ctx.db.get(id)` probes every table (a UNION over all of them)
 *   and then re-reads the row under the policy: three statements per temporary
 *   thread, which the list now fetches in one `in` read.
 * - A read per id on a `.global()` table is a D1 round trip each deployed;
 *   attachment and ownership lookups now read a page's ids at once.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { signDocsForDisplay } from "../agent/display-media";
import { listThreadsByProject } from "../agent/projects";
import { listThreadsByUserId } from "../agent/threads";
import { hashPasscode, mintUnlockProof, newPasscodeEpoch } from "../lib/thread-lock";
import { ownedStorageKeys } from "../lib/storage-ownership";
import schema from "../schema";
import { getThreadListData, getThreadWithData } from "./composite";
import { getChildThreads, getThreadUIMessages } from "./functions";
import { withholdOwnerOnlyParts } from "./lib/private-tool-results";
import { loadChatFiles } from "./lib/message-reference-ids";
import { getActiveStreamForThread } from "./streaming";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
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

const OWNER = "user-owner";
const OTHER = "user-other";
const THREADS = 600;
const TEMPORARY = 10;
const PINNED = 5;
const MESSAGES = 300;

const seed = async (harness: ReturnType<typeof lunoraTest>) =>
    await harness.run(async (context: any) => {
        const ids: string[] = [];

        for (let index = 0; index < THREADS; index += 1) {
            const isTemporary = index >= THREADS - TEMPORARY;
            const threadId = await context.db.insert("threads", {
                deleted: index === 7,
                model: "m",
                // Only every other thread was ever reordered by hand.
                ...(index % 2 === 0 && { order: index }),
                ...(index < PINNED && { pinnedAt: 100 - index }),
                ...(isTemporary && { isTemporary: true }),
                status: "active",
                title: `t${String(index)}`,
                userId: OWNER,
            });

            if (isTemporary) {
                await context.db.insert("temporaryThreads", { expiresAt: Date.now() + 60_000 * (THREADS - index), threadId, userId: OWNER });
            }

            ids.push(threadId);
        }

        // Someone else's rows must neither show up nor be read.
        await context.db.insert("threads", { model: "m", order: 0, pinnedAt: 1, status: "active", title: "theirs", userId: OTHER });
        await context.db.insert("threadRelationships", { branchType: "branch", createdAt: 1, parentThreadId: ids[0], threadId: ids[1], userId: OWNER });
        await context.db.insert("threadTags", { color: "red", name: "work", order: 0, userId: OWNER });
        await context.db.insert("followupSuggestions", { lastMessageId: "m-last", suggestions: ["next?"], threadId: ids[0] });

        for (let index = 0; index < MESSAGES; index += 1) {
            const isReply = index % 2 === 1;

            await context.db.insert("messages", {
                message: { content: `m${String(index)}`, role: isReply ? "assistant" : "user" },
                order: Math.floor(index / 2),
                status: "success",
                stepOrder: isReply ? 1 : 0,
                text: `m${String(index)}`,
                threadId: ids[0],
                tool: false,
                ...(isReply && { usage: { completionTokens: 2, promptTokens: 3, totalTokens: 5 } }),
                userId: OWNER,
            });
        }

        return ids;
    });

describe("thread list and thread page cost", () => {
    it("getThreadListData reads each list once, bounded, in parallel", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(
                async () => (await harness.withIdentity({ userId: OWNER }).query(getThreadListData as never, {} as never)) as any,
            );

            // The page: the first 100 of the `by_user_and_status` walk (the
            // deleted thread sorts first), minus the deleted and temporary ones.
            expect(result.threads.page).toHaveLength(100 - 1 - TEMPORARY);
            expect(result.threads.page.every((thread: any) => thread.userId === OWNER && !thread.isTemporary && !thread.deleted)).toBe(true);
            expect(result.temporaryThreads.page.map((thread: any) => thread._id)).toEqual(ids.slice(THREADS - TEMPORARY).toReversed());
            expect(result.pinnedThreads.map((thread: any) => thread.pinnedAt)).toEqual([96, 97, 98, 99, 100]);
            // Every hand-ordered thread but the deleted one, never crowded out by unordered ones.
            expect(result.threadOrders).toHaveLength(THREADS / 2);
            expect(result.threadOrders.map((thread: any) => thread.order)).toEqual(
                result.threadOrders.map((thread: any) => thread.order).toSorted((a: number, b: number) => a - b),
            );
            expect(result.relationships).toEqual([{ branchPoint: undefined, branchType: "branch", createdAt: 1, parentThreadId: ids[0], threadId: ids[1] }]);
            expect(result.tags).toMatchObject([{ color: "red", name: "work", order: 0 }]);

            // Was 37 statements (10 temporary threads × 3 for an un-hinted get,
            // plus a `count()`) and ~1,230 rows (every list read the whole range).
            // Pinned threads are two index reads now: trashed-false rows, then never-trashed ones.
            // Plus the caller's own grants on the listed chats, 25 chats a statement (89 + 10 listed: 4), for the participants.
            // Plus two for the collections: the person's `threadCollections` (one statement) and their collected chats
            // (`by_user_and_collection`, one statement), both empty here: 14.
            expect(cost.statements, JSON.stringify(cost.byTable)).toBe(14);
            // 101 (page + lookahead) + 10 + 10 temporary + 5 pinned + 300 ordered + 1 + 1.
            expect(cost.rowsRead).toBe(428);
            expect(result.threadCollections).toEqual([]);
            expect(result.collectedThreads).toEqual([]);
        } finally {
            harness.close();
        }
    });

    it("getThreadListData with 20 full collections reads the collected chats once, at most 500, and a member past the page arrives", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);
            // 500 chats that are neither deleted nor temporary: indexes 90 to 589.
            const members = ids.slice(90, 590);

            await harness.run(async (context: any) => {
                for (let collection = 0; collection < 20; collection += 1) {
                    const collectionId = await context.db.insert("threadCollections", {
                        color: "gray",
                        createdAt: collection,
                        name: `Collection ${String(collection)}`,
                        updatedAt: collection,
                        userId: OWNER,
                    });

                    const filedHere = members.slice(collection * 25, collection * 25 + 25);

                    for (const threadId of filedHere) {
                        await context.db.patch("threads", threadId, { collectionId });
                    }
                }

                // Someone else's collected chat must neither show up nor be read.
                const theirs = await context.db.insert("threadCollections", { color: "red", createdAt: 1, name: "theirs", updatedAt: 1, userId: OTHER });

                await context.db.insert("threads", { collectionId: theirs, model: "m", status: "active", title: "theirs", userId: OTHER });
            });

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(
                async () => (await harness.withIdentity({ userId: OWNER }).query(getThreadListData as never, {} as never)) as any,
            );
            const onPage = new Set(result.threads.page.map((thread: any) => thread._id));

            expect(result.threadCollections).toHaveLength(20);
            expect(result.collectedThreads).toHaveLength(500);
            expect(result.collectedThreads.every((thread: any) => thread.userId === OWNER && typeof thread.collectionId === "string")).toBe(true);
            // A member the 100-row page did not reach is in the list all the same.
            expect(result.collectedThreads.some((thread: any) => !onPage.has(thread._id))).toBe(true);
            // Still the two added statements, however many chats are collected: one read of the collections, one of the collected chats.
            expect(cost.statements, JSON.stringify(cost.byTable)).toBe(14);
            // The collected read is capped at 500, so the whole read stays near the empty case's plus those 520 rows.
            expect(cost.rowsRead).toBeLessThanOrEqual(428 + 20 + 500 + 1);
        } finally {
            harness.close();
        }
    });

    it("getThreadWithData reads its page, and sums the usage of that page only", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const [threadId] = await seed(harness);

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(
                async () => (await harness.withIdentity({ userId: OWNER }).query(getThreadWithData as never, { threadId } as never)) as any,
            );

            expect(result.usage).toEqual({ cachedInputTokens: 0, inputTokens: 15, outputTokens: 10, reasoningTokens: 0, totalTokens: 25 });
            expect(result.suggestions).toEqual({ lastMessageId: "m-last", suggestions: ["next?"] });
            expect(result.messages.page).toHaveLength(10);

            expect(cost.byTable.messages).toBe(1);
            // 11 (the page + lookahead) + 1 (suggestions) + 1 (the thread): the page no
            // longer re-reads the thread row to see whether it is locked.
            expect(cost.rowsRead).toBe(13);
            // One thread row read, by `resolveThreadReadAccess` (reported as the `systemDb` get probe).
            expect(cost.byTable["(get probe)"], JSON.stringify(cost.byTable)).toBe(1);
        } finally {
            harness.close();
        }
    });

    it("a locked thread opened with its proof reads the thread and the passcode once", async () => {
        const harness = lunoraTest(schema as never);
        const previousSecret = process.env.STORAGE_SIGNING_SECRET;

        try {
            const secret = "c".repeat(40);

            process.env.STORAGE_SIGNING_SECRET = secret;

            const epoch = newPasscodeEpoch();
            const hashed = await hashPasscode("passcode-1", 1000);
            const threadId: string = await harness.run(async (context: any) => {
                const id = await context.db.insert("threads", {
                    lockedAt: Date.now() - 60_000,
                    model: "m",
                    status: "active",
                    title: "locked",
                    userId: OWNER,
                });

                await context.db.insert("threadPasscodes", {
                    createdAt: 1,
                    epoch,
                    failedAttempts: 0,
                    hash: hashed.hash,
                    iterations: hashed.iterations,
                    salt: hashed.salt,
                    threadId: id,
                    updatedAt: 1,
                    userId: OWNER,
                });
                await context.db.insert("messages", {
                    message: { content: "secret", role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: "secret",
                    threadId: id,
                    tool: false,
                    userId: OWNER,
                });

                return id;
            });
            const { proof } = await mintUnlockProof({ epoch, threadId, userId: OWNER }, secret, Date.now());

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(
                async () => (await harness.withIdentity({ userId: OWNER }).query(getThreadWithData as never, { threadId, unlockProof: proof } as never)) as any,
            );

            expect(result.messages.page).toHaveLength(1);

            // `resolveThreadReadAccess` reads the thread row and checks the lock's proof; the
            // page handler must not read either again (was 2 thread + 2 passcode reads, 7 statements, 5 rows).
            expect(cost.byTable["(get probe)"], JSON.stringify(cost)).toBe(1);
            expect(cost.byTable.threadPasscodes, JSON.stringify(cost)).toBe(1);
            expect(cost.rowsRead, JSON.stringify(cost)).toBe(3);
            expect(cost.statements, JSON.stringify(cost)).toBe(5);
        } finally {
            if (previousSecret === undefined) {
                delete process.env.STORAGE_SIGNING_SECRET;
            } else {
                process.env.STORAGE_SIGNING_SECRET = previousSecret;
            }

            harness.close();
        }
    });

    it("a linear thread's page reads its page, for the owner and for a grantee", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const [threadId] = await seed(harness);

            await harness.run(async (context: any) => {
                await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: OTHER });
            });

            const pageOf = async (userId: string) =>
                await measureDb(
                    async () =>
                        (await harness
                            .withIdentity({ userId })
                            .query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId } as never)) as any,
                );
            const owner = await pageOf(OWNER);
            const grantee = await pageOf(OTHER);

            expect(grantee.result.page.map((message: any) => message.id)).toEqual(owner.result.page.map((message: any) => message.id));
            expect(owner.result.page.length).toBeGreaterThan(0);

            for (const { cost } of [owner, grantee]) {
                // Was all 300 of the thread's messages behind `rls()`.
                expect(cost.rowsRead, JSON.stringify(cost.byTable)).toBeLessThan(40);
            }
        } finally {
            harness.close();
        }
    });

    it("a branched thread's page costs about its size, however long the thread", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await harness.run(async (context: any) => {
                const thread = await context.db.insert("threads", { model: "m", status: "active", title: "branched", userId: OWNER });
                let prompt: string | undefined;
                let leaf: string | undefined;

                for (let index = 0; index < 400; index += 1) {
                    const isReply = index % 2 === 1;

                    leaf = await context.db.insert("messages", {
                        message: { content: `m${String(index)}`, role: isReply ? "assistant" : "user" },
                        order: Math.floor(index / 2),
                        status: "success",
                        stepOrder: isReply ? 1 : 0,
                        text: `m${String(index)}`,
                        threadId: thread,
                        tool: false,
                        userId: OWNER,
                    });
                    prompt ??= leaf;
                }

                // A regenerated first reply makes the thread branched.
                await context.db.insert("messages", {
                    message: { content: "alt", role: "assistant" },
                    order: 0,
                    parentMessageId: prompt,
                    status: "success",
                    stepOrder: 2,
                    text: "alt",
                    threadId: thread,
                    tool: false,
                    userId: OWNER,
                });
                await context.db.patch("threads", thread, { activeLeafMessageId: leaf });

                return thread;
            });
            const { cost, result } = await measureDb(
                async () =>
                    (await harness
                        .withIdentity({ userId: OWNER })
                        .query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId } as never)) as any,
            );

            expect(result.page).toHaveLength(10);
            expect(result.continueCursor.startsWith("branch:")).toBe(true);

            // Was 829 rows at 400 messages (and 229 at 100): each `.first()` of
            // the walk read the rest of the thread. Now the same at any length.
            // +1: the page reads its thread once to see whether it is locked (agent/messages.ts withoutLockedThreads).
            // One read asks which rows of the page are branch points at all; the rest are not looked at for siblings.
            expect(cost.rowsRead).toBe(15);
            // 37 (was 35): the passcode lock check adds two statements to a branched page (follow-up: pass the lock state down instead of re-reading).
            expect(cost.statements, JSON.stringify(cost.byTable)).toBeLessThanOrEqual(37);
        } finally {
            harness.close();
        }
    });

    it("getActiveStreamForThread reads the live stream, not every stream the thread had", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const { live, threadId } = await harness.run(async (context: any) => {
                const thread = await context.db.insert("threads", { model: "m", status: "active", title: "streams", userId: OWNER });
                const stream = (status: string) => {
                    return {
                        expiresAt: Date.now() + 60_000,
                        messageId: "m",
                        status,
                        streamingConfig: { contentType: "text", model: "m" },
                        threadId: thread,
                        userId: OWNER,
                    };
                };

                for (let index = 0; index < 50; index += 1) {
                    await context.db.insert("persistentStreams", stream("done"));
                }

                return { live: await context.db.insert("persistentStreams", stream("streaming")), threadId: thread };
            });
            const { cost, result } = await measureDb(
                async () => await harness.withIdentity({ userId: OWNER }).query(getActiveStreamForThread as never, { threadId } as never),
            );

            expect(result).toEqual({ streamId: live });
            // Was 51: the status test ran in memory over every stream of the thread.
            expect(cost.byTable.persistentStreams).toBe(1);
            expect(cost.rowsRead).toBeLessThanOrEqual(2);
        } finally {
            harness.close();
        }
    });

    it("a page's attachments are looked up in one `chatFiles` read each, not one per file", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const fileIds: string[] = await harness.run(async (context: any) => {
                const ids: string[] = [];

                for (let index = 0; index < 8; index += 1) {
                    ids.push(
                        await context.db.insert("chatFiles", {
                            hash: `h${String(index)}`,
                            lastTouchedAt: 0,
                            mediaType: "image/png",
                            nsfwStatus: index === 3 ? "blocked" : "safe",
                            refcount: 1,
                            storageId: `agent-files/key-${String(index)}`,
                        }),
                    );
                }

                return ids;
            });
            const docs = fileIds.map((fileId) => {
                return { fileIds: [fileId], message: { content: "no media", role: "user" } };
            });
            const wanted = [...fileIds, "missing-file"];

            const loaded = await measureDb(async () => await harness.run(async (context: any) => await loadChatFiles(context, wanted)));
            const signed = await measureDb(async () => await harness.run(async (context: any) => await signDocsForDisplay(context, docs as never)));
            const signedFromLoaded = await measureDb(
                async () => await harness.run(async (context: any) => await signDocsForDisplay(context, docs as never, { chatFiles: loaded.result })),
            );

            expect(loaded.result.get(fileIds[3]!)?.nsfwStatus).toBe("blocked");
            expect(loaded.result.get(fileIds[0]!)?.nsfwStatus).toBe("safe");
            expect(loaded.result.has("missing-file")).toBe(false);
            expect(signed.result).toEqual(docs);
            expect(signedFromLoaded.result).toEqual(docs);
            // Each was 8 statements, every one a D1 round trip deployed.
            expect(loaded.cost.byTable).toEqual({ chatFiles: 1 });
            expect(signed.cost.byTable).toEqual({ chatFiles: 1 });
            // Given the rows already read, signing reads none.
            expect(signedFromLoaded.cost.byTable).toEqual({});
        } finally {
            harness.close();
        }
    });

    it("ownedStorageKeys decides a page of keys in three reads", async () => {
        const harness = lunoraTest(schema as never);
        const hash = (index: number) => String(index).padStart(64, "0");
        const chatKey = (index: number) => `agent-files/${hash(index)}`;

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 5; index += 1) {
                    const fileId = await context.db.insert("chatFiles", {
                        hash: hash(index),
                        lastTouchedAt: 0,
                        mediaType: "image/png",
                        refcount: 1,
                        storageId: chatKey(index),
                    });

                    // Granted to the owner for 0-2, to someone else for 3-4.
                    await context.db.insert("chatFileAccess", { createdAt: 0, fileId, userId: index < 3 ? OWNER : OTHER });
                }

                await context.db.insert("files", { key: "vault/mine", name: "a", size: 1, type: "image/png", userId: OWNER });
                await context.db.insert("files", { key: "vault/theirs", name: "b", size: 1, type: "image/png", userId: OTHER });
            });

            const keys = [...[0, 1, 2, 3, 4].map((index) => chatKey(index)), "vault/mine", "vault/theirs", "vault/nobody", chatKey(9)];
            const { cost, result } = await measureDb(async () => await harness.run(async (context: any) => await ownedStorageKeys(context.db, OWNER, keys)));

            expect(result).toEqual(new Set([chatKey(0), chatKey(1), chatKey(2), "vault/mine"]));
            // Was one chain per key: 9 keys, up to 3 reads each, grants sequential.
            expect(cost.byTable).toEqual({ chatFileAccess: 1, chatFiles: 1, files: 1 });
        } finally {
            harness.close();
        }
    });

    it("listThreadsByUserId reads one page, on each of its three index walks", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 300; index += 1) {
                    await context.db.insert("threads", {
                        model: "m",
                        // A third personal, a third in the org, a third in its team.
                        ...(index % 3 !== 0 && { organizationId: "org-1" }),
                        ...(index % 3 === 2 && { teamId: "team-1" }),
                        status: "active",
                        title: `t${String(index)}`,
                        userId: OWNER,
                    });
                }
            });

            const as = harness.withIdentity({ userId: OWNER });
            const page = { cursor: null, numItems: 20 };
            const personal = await measureDb(
                async () => (await as.query(listThreadsByUserId as never, { organizationId: null, paginationOpts: page } as never)) as any,
            );
            const org = await measureDb(
                async () => (await as.query(listThreadsByUserId as never, { organizationId: "org-1", paginationOpts: page } as never)) as any,
            );
            const team = await measureDb(
                async () => (await as.query(listThreadsByUserId as never, { paginationOpts: page, teamId: "team-1" } as never)) as any,
            );
            const all = await measureDb(async () => (await as.query(listThreadsByUserId as never, { paginationOpts: page } as never)) as any);

            expect(personal.result.page.every((thread: any) => thread.organizationId === undefined)).toBe(true);
            expect(org.result.page.every((thread: any) => thread.organizationId === "org-1")).toBe(true);
            expect(team.result.page.every((thread: any) => thread.teamId === "team-1")).toBe(true);

            for (const { cost, result } of [personal, org, team, all]) {
                expect(result.page).toHaveLength(20);
                expect(result.isDone).toBe(false);
                // Was the caller's whole index range: 100 to 300 rows here.
                expect(cost).toMatchObject({ rowsRead: 21, statements: 1 });
            }

            // The cursor continues exactly where the page stopped.
            const next: any = await as.query(listThreadsByUserId as never, { paginationOpts: { cursor: all.result.continueCursor, numItems: 20 } } as never);
            const both: any = await as.query(listThreadsByUserId as never, { paginationOpts: { cursor: null, numItems: 40 } } as never);

            expect([...all.result.page, ...next.page].map((thread: any) => thread._id)).toEqual(both.page.map((thread: any) => thread._id));
        } finally {
            harness.close();
        }
    });

    it("listThreadsByProject reads one page of the project's threads", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const projectId = await harness.run(async (context: any) => {
                const project = await context.db.insert("projects", { createdAt: 0, title: "p", userId: OWNER });

                for (let index = 0; index < 200; index += 1) {
                    await context.db.insert("threads", { model: "m", projectId: project, status: "active", title: `t${String(index)}`, userId: OWNER });
                }

                return project;
            });
            const as = harness.withIdentity({ userId: OWNER });
            const first = await measureDb(
                async () => (await as.query(listThreadsByProject as never, { paginationOpts: { cursor: null, numItems: 20 }, projectId } as never)) as any,
            );
            const next: any = await as.query(
                listThreadsByProject as never,
                { paginationOpts: { cursor: first.result.continueCursor, numItems: 20 }, projectId } as never,
            );
            const both: any = await as.query(listThreadsByProject as never, { paginationOpts: { cursor: null, numItems: 40 }, projectId } as never);

            expect(first.result.page).toHaveLength(20);
            expect(first.result.isDone).toBe(false);
            // Newest first.
            expect(first.result.page.map((thread: any) => thread._creationTime)).toEqual(
                first.result.page.map((thread: any) => thread._creationTime).toSorted((a: number, b: number) => b - a),
            );
            expect([...first.result.page, ...next.page].map((thread: any) => thread._id)).toEqual(both.page.map((thread: any) => thread._id));
            // Was all 200 behind `rls()`: the project row, then the page and its lookahead.
            expect(first.cost.rowsRead, JSON.stringify(first.cost.byTable)).toBeLessThanOrEqual(1 + 21);
            // Someone else sees none of it.
            expect(((await harness.withIdentity({ userId: OTHER }).query(listThreadsByProject as never, { projectId } as never)) as any).page).toEqual([]);
        } finally {
            harness.close();
        }
    });

    it("withholdOwnerOnlyParts reads the page's thread once, and none for a reader with no person", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const rows = await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { model: "m", status: "active", title: "t", userId: OWNER });
                const page = [];

                for (let index = 0; index < 10; index += 1) {
                    const message = {
                        content: [
                            {
                                output: {
                                    type: "json",
                                    value: {
                                        chats: [{ id: `c${String(index)}`, lastActivityAt: 1, title: `Salary talks ${String(index)}` }],
                                        collections: [],
                                        truncated: false,
                                    },
                                },
                                toolCallId: `call-${String(index)}`,
                                toolName: "listChats",
                                type: "tool-result",
                            },
                        ],
                        role: "tool",
                    };

                    await context.db.insert("messages", {
                        message,
                        order: index,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: true,
                        userId: OWNER,
                    });
                    page.push({ message, threadId });
                }

                return page;
            });

            await warmGlobalDb(harness);

            const measured = async (readerId: string | null) =>
                await measureDb(async () => await harness.run(async (context: any) => await withholdOwnerOnlyParts(context, readerId, rows)));
            const other = await measured(OTHER);
            const owner = await measured(OWNER);
            const anonymous = await measured(null);

            expect(JSON.stringify(other.result)).not.toContain("Salary talks");
            expect(owner.result).toStrictEqual(rows);
            expect(anonymous.result).toStrictEqual(other.result);
            // Was one thread read per row: 10 statements and 10 rows.
            expect(other.cost, JSON.stringify(other.cost.byTable)).toMatchObject({ rowsRead: 1, statements: 1 });
            expect(owner.cost, JSON.stringify(owner.cost.byTable)).toMatchObject({ rowsRead: 1, statements: 1 });
            expect(anonymous.cost, JSON.stringify(anonymous.cost.byTable)).toMatchObject({ rowsRead: 0, statements: 0 });
        } finally {
            harness.close();
        }
    });

    describe("getChildThreads", () => {
        /** A parent with `children` branches of the owner, one of someone else's, one whose chat is gone, and one branch listed twice. */
        const seedBranches = async (harness: ReturnType<typeof lunoraTest>, children: number) =>
            await harness.run(async (context: any) => {
                const insertThread = async (userId: string, title: string) =>
                    await context.db.insert("threads", { mode: "text", model: "m", status: "active", title, userId });
                const parentThreadId = await insertThread(OWNER, "parent");
                const link = async (threadId: string) =>
                    await context.db.insert("threadRelationships", { branchType: "branch", createdAt: 1, parentThreadId, threadId, userId: OWNER });
                const own: string[] = [];

                for (let index = 0; index < children; index += 1) {
                    const threadId = await insertThread(OWNER, `child-${String(index)}`);

                    own.push(threadId);
                    await link(threadId);
                }

                await link(await insertThread(OTHER, "theirs"));

                const gone = await insertThread(OWNER, "gone");

                await link(gone);
                await context.db.delete("threads", gone);
                // The same branch again: each relationship row is one result.
                await link(own[0] as string);

                return { own, parentThreadId };
            });

        const read = async (harness: ReturnType<typeof lunoraTest>, parentThreadId: string) => {
            await warmGlobalDb(harness);

            return await measureDb(
                async () =>
                    (await harness.withIdentity({ userId: OWNER }).query(getChildThreads as never, { parentThreadId } as never)) as {
                        _id: string;
                        userId: string;
                    }[],
            );
        };

        const expectedIds = async (harness: ReturnType<typeof lunoraTest>, parentThreadId: string, own: string[]) => {
            const relationships = await harness.run(
                async (context: any) =>
                    await context.db
                        .query("threadRelationships")
                        .withIndex("by_parent_and_thread", (q: any) => q.eq("parentThreadId", parentThreadId))
                        .collect(),
            );

            return (relationships as { threadId: string }[]).map((relationship) => relationship.threadId).filter((threadId) => own.includes(threadId));
        };

        it("reads a few branches in one `threads` read, keeping order, a branch listed twice, and only the caller's own", async () => {
            const harness = lunoraTest(schema as never);

            try {
                const { own, parentThreadId } = await seedBranches(harness, 5);
                const { cost, result } = await read(harness, parentThreadId);

                expect(result.map((child) => child._id)).toEqual(await expectedIds(harness, parentThreadId, own));
                expect(result).toHaveLength(own.length + 1);
                expect(result.every((child) => child.userId === OWNER)).toBe(true);
                // The parent (a probe and its re-read under the policy), the relationships, then every branch at once.
                // Was a probe and a re-read for each branch too: 18 statements.
                expect(cost.byTable.threads, JSON.stringify(cost.byTable)).toBe(2);
                expect(cost.statements, JSON.stringify(cost.byTable)).toBe(4);
            } finally {
                harness.close();
            }
        });

        it("reads many branches in one `threads` read per 90, not one per branch", async () => {
            const harness = lunoraTest(schema as never);

            try {
                const { own, parentThreadId } = await seedBranches(harness, 150);
                const { cost, result } = await read(harness, parentThreadId);

                expect(result.map((child) => child._id)).toEqual(await expectedIds(harness, parentThreadId, own));
                expect(result).toHaveLength(own.length + 1);
                expect(result.every((child) => child.userId === OWNER)).toBe(true);
                // The parent as above, then the branches in two reads (152 distinct ids: 90 and 62). Was 308 statements.
                expect(cost.byTable.threads, JSON.stringify(cost.byTable)).toBe(3);
                expect(cost.statements, JSON.stringify(cost.byTable)).toBe(5);
            } finally {
                harness.close();
            }
        });

        it("reads no branch for a parent with none", async () => {
            const harness = lunoraTest(schema as never);

            try {
                const parentThreadId = await harness.run(
                    async (context: any) => await context.db.insert("threads", { mode: "text", model: "m", status: "active", title: "parent", userId: OWNER }),
                );
                const { cost, result } = await read(harness, parentThreadId);

                expect(result).toEqual([]);
                expect(cost.byTable.threads, JSON.stringify(cost.byTable)).toBe(1);
            } finally {
                harness.close();
            }
        });
    });
});
