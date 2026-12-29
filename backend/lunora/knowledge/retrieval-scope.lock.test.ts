/**
 * Knowledge attached to a LOCKED chat is that chat's content, so the search
 * scope for it needs the chat's proof, or an admitted run. Without either, the
 * scope is explicitly empty (never the whole knowledge base). With either, the
 * chat's own attachments are searched, the way an unlocked chat's are.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { measureDb } from "../../test/db-cost";
import { hashPasscode, mintUnlockProof, newPasscodeEpoch } from "../lib/thread-lock";
import schema from "../schema";
import { gatedKnowledgeFileIds, resolveRetrievalScope } from "./collections";

const SECRET = "test-storage-signing-secret";
const OWNER = "owner-knowledge";
const PASSCODE = "passcode-knowledge";

let harness: ReturnType<typeof lunoraTest>;
let lockedId: string;
let openId: string;
let fileId: string;
let epoch: string;
let hashed: Awaited<ReturnType<typeof hashPasscode>>;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const insertFile = async (name: string, collectionId?: string) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("knowledgeFiles", {
                ...(collectionId && { collectionId }),
                createdAt: 1,
                mimeType: "text/plain",
                name,
                size: 10,
                status: "indexed",
                userId: OWNER,
            }),
    );

const insertThread = async (locked: boolean) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threads", {
                createdAt: 1,
                ...(locked && { lockedAt: 2 }),
                status: "active",
                title: locked ? "Locked" : "Open",
                updatedAt: 3,
                userId: OWNER,
            }),
    );

const insertPasscode = async (threadId: string) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threadPasscodes", {
                createdAt: 1,
                epoch,
                failedAttempts: 0,
                hash: hashed.hash,
                iterations: hashed.iterations,
                salt: hashed.salt,
                threadId,
                updatedAt: 1,
                userId: OWNER,
            }),
    );

const insertLockedThread = async () => {
    const threadId = await insertThread(true);

    await insertPasscode(threadId);

    return threadId;
};

const insertCollection = async (name = "Collection") =>
    await run(async (ctx) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name, updatedAt: 1, userId: OWNER }));

const linkFile = async (threadId: string, knowledgeFileId: string) =>
    await run(async (ctx) => await ctx.db.insert("threadKnowledge", { addedAt: 1, knowledgeFileId, threadId }));

const linkCollection = async (threadId: string, collectionId: string) =>
    await run(async (ctx) => await ctx.db.insert("knowledgeCollectionLinks", { addedAt: 1, collectionId, threadId, userId: OWNER }));

const scopeOf = async (threadId: string, options: { admittedRun?: boolean; unlockProof?: string } = {}) =>
    (await run(async (ctx) => await ctx.runQuery(resolveRetrievalScope, { threadId, userId: OWNER, ...options }))) as {
        fileIds: string[];
        hasExplicitScope: boolean;
    };

const proofFor = async (proofEpoch: string = epoch) => {
    const { proof } = await mintUnlockProof({ epoch: proofEpoch, threadId: lockedId, userId: OWNER }, SECRET, Date.now());

    return proof;
};

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = SECRET;
    harness = lunoraTest(schema as never);
    epoch = newPasscodeEpoch();
    hashed = await hashPasscode(PASSCODE, 1000);

    lockedId = await insertThread(true);
    openId = await insertThread(false);
    await insertPasscode(lockedId);

    fileId = await insertFile("salary.txt");
    await linkFile(lockedId, fileId);
    await linkFile(openId, fileId);
});

describe("resolveRetrievalScope for a locked chat", () => {
    it("gives the owner an explicit empty scope without a proof or an admitted run (negative)", async () => {
        await expect(scopeOf(lockedId)).resolves.toEqual({ fileIds: [], foreign: [], hasExplicitScope: true });
    });

    it("searches the chat's own attachments with a valid proof (positive)", async () => {
        const scope = await scopeOf(lockedId, { unlockProof: await proofFor() });

        expect(scope.fileIds).toEqual([fileId]);
        expect(scope.hasExplicitScope).toBe(true);
    });

    it("searches them for a run admitted under the lock (positive)", async () => {
        const scope = await scopeOf(lockedId, { admittedRun: true });

        expect(scope.fileIds).toEqual([fileId]);
    });

    it("refuses a proof from an older epoch, so a re-lock also closes the search (negative)", async () => {
        const scope = await scopeOf(lockedId, { unlockProof: await proofFor(newPasscodeEpoch()) });

        expect(scope).toEqual({ fileIds: [], foreign: [], hasExplicitScope: true });
    });

    it("answers an admitted locked chat with no attachments as no explicit scope, so the general index applies", async () => {
        const bare = await run(async (ctx) => await ctx.db.insert("threads", { createdAt: 1, lockedAt: 2, status: "active", userId: OWNER }));
        const scope = await run(async (ctx) => await ctx.runQuery(resolveRetrievalScope, { admittedRun: true, threadId: bare, userId: OWNER }));

        expect(scope).toEqual({ fileIds: [], foreign: [], hasExplicitScope: false });
    });

    it("leaves an unlocked chat's attachments in scope with no proof (baseline)", async () => {
        const scope = await scopeOf(openId);

        expect(scope.fileIds).toEqual([fileId]);
    });
});

describe("gatedKnowledgeFileIds: knowledge on a locked chat is gated for id and index searches", () => {
    const gated = async (options: { admittedRun?: boolean; threadId?: string; unlockProof?: string } = {}) =>
        (await run(async (ctx) => await ctx.runQuery(gatedKnowledgeFileIds, { userId: OWNER, ...options }))) as string[];

    it("gates a file attached to the locked chat when nothing opens it (negative)", async () => {
        await expect(gated()).resolves.toContain(fileId);
    });

    it("leaves a file attached only to the unlocked chat alone (positive)", async () => {
        const openOnly = await run(
            async (ctx) =>
                await ctx.db.insert("knowledgeFiles", { createdAt: 1, mimeType: "text/plain", name: "open.txt", size: 1, status: "indexed", userId: OWNER }),
        );

        await run(async (ctx) => {
            await ctx.db.insert("threadKnowledge", { addedAt: 1, knowledgeFileId: openOnly, threadId: openId });
        });

        expect(await gated()).not.toContain(openOnly);
    });

    it("opens the named locked chat with its valid proof (positive)", async () => {
        expect(await gated({ threadId: lockedId, unlockProof: await proofFor() })).not.toContain(fileId);
    });

    it("opens the named locked chat for an admitted run (positive)", async () => {
        expect(await gated({ admittedRun: true, threadId: lockedId })).not.toContain(fileId);
    });

    it("keeps it gated for a proof from an older epoch (negative)", async () => {
        expect(await gated({ threadId: lockedId, unlockProof: await proofFor(newPasscodeEpoch()) })).toContain(fileId);
    });

    it("gates a file reached through a collection the locked chat holds (negative)", async () => {
        const collectionId = await run(
            async (ctx) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Salary", updatedAt: 1, userId: OWNER }),
        );
        const collectionFileId = await run(
            async (ctx) =>
                await ctx.db.insert("knowledgeFiles", {
                    collectionId,
                    createdAt: 1,
                    mimeType: "text/plain",
                    name: "pay.txt",
                    size: 1,
                    status: "indexed",
                    userId: OWNER,
                }),
        );

        await run(async (ctx) => {
            await ctx.db.insert("knowledgeCollectionLinks", { addedAt: 1, collectionId, threadId: lockedId, userId: OWNER });
        });

        expect(await gated()).toContain(collectionFileId);
    });

    it("unions direct and distinct collection files across several locked chats", async () => {
        const otherLockedId = await insertLockedThread();
        const otherDirect = await insertFile("other.txt");

        await linkFile(otherLockedId, otherDirect);
        const firstCollectionId = await insertCollection("First");
        const firstCollectionFile = await insertFile("first.txt", firstCollectionId);
        const secondCollectionId = await insertCollection("Second");
        const secondCollectionFile = await insertFile("second.txt", secondCollectionId);

        await linkCollection(lockedId, firstCollectionId);
        await linkCollection(otherLockedId, secondCollectionId);

        const result = await gated();

        expect(new Set(result)).toEqual(new Set([fileId, firstCollectionFile, otherDirect, secondCollectionFile]));
    });

    it("opens the named chat by proof or admitted run while another locked chat and a shared collection stay gated", async () => {
        const otherLockedId = await insertLockedThread();
        const otherFile = await insertFile("other.txt");

        await linkFile(otherLockedId, otherFile);
        const sharedCollectionId = await insertCollection("Shared");
        const sharedFile = await insertFile("shared.txt", sharedCollectionId);

        await linkCollection(lockedId, sharedCollectionId);
        await linkCollection(otherLockedId, sharedCollectionId);

        for (const open of [{ unlockProof: await proofFor() }, { admittedRun: true }]) {
            const result = await gated({ ...open, threadId: lockedId });

            expect(result).not.toContain(fileId);
            expect(result).toContain(otherFile);
            expect(result).toContain(sharedFile);
        }
    });

    it("gates a collection linked from two locked chats once", async () => {
        const otherLockedId = await insertLockedThread();
        const collectionId = await insertCollection("Shared");
        const collectionFileId = await insertFile("shared.txt", collectionId);

        await linkCollection(lockedId, collectionId);
        await linkCollection(otherLockedId, collectionId);

        const result = await gated();

        expect(result.filter((id) => id === collectionFileId)).toEqual([collectionFileId]);
    });

    it("ignores stale passcodes for unlocked or missing chats", async () => {
        const openCollectionId = await insertCollection("Open");
        const openCollectionFile = await insertFile("open-collection.txt", openCollectionId);

        await linkCollection(openId, openCollectionId);
        await insertPasscode(openId);

        const goneId = await insertThread(false);

        await run(async (ctx) => await ctx.db.delete("threads", goneId));
        await insertPasscode(goneId);

        const result = await gated();

        expect(result).not.toContain(openCollectionFile);
        expect(result).toContain(fileId);
    });

    it("returns every direct file of 100 locked chats across read batches", async () => {
        const expected = [fileId];

        await run(async (ctx) => {
            for (let index = 0; index < 99; index += 1) {
                const threadId = await ctx.db.insert("threads", {
                    createdAt: 1,
                    lockedAt: 2,
                    status: "active",
                    title: "Locked",
                    updatedAt: 3,
                    userId: OWNER,
                });

                await ctx.db.insert("threadPasscodes", {
                    createdAt: 1,
                    epoch,
                    failedAttempts: 0,
                    hash: hashed.hash,
                    iterations: hashed.iterations,
                    salt: hashed.salt,
                    threadId,
                    updatedAt: 1,
                    userId: OWNER,
                });
                const file = await ctx.db.insert("knowledgeFiles", {
                    createdAt: 1,
                    mimeType: "text/plain",
                    name: `file-${String(index)}.txt`,
                    size: 10,
                    status: "indexed",
                    userId: OWNER,
                });

                await ctx.db.insert("threadKnowledge", { addedAt: 1, knowledgeFileId: file, threadId });
                expected.push(file);
            }
        });

        const result = await gated();

        expect(result).toHaveLength(100);
        expect(new Set(result)).toEqual(new Set(expected));
    });

    it("reads locked chats and their collections in a constant handful of statements, none on .global()", async () => {
        const otherLockedId = await insertLockedThread();
        const otherDirect = await insertFile("other.txt");

        await linkFile(otherLockedId, otherDirect);
        const collectionFiles: string[] = [];

        for (const [index, threadId] of [lockedId, lockedId, otherLockedId].entries()) {
            const collectionId = await insertCollection(`Collection ${String(index)}`);
            const collectionFile = await insertFile(`collection-${String(index)}.txt`, collectionId);

            await linkCollection(threadId, collectionId);
            collectionFiles.push(collectionFile);
        }

        const { cost, result } = await measureDb(async () => await gated());

        expect(new Set(result)).toEqual(new Set([fileId, otherDirect, ...collectionFiles]));
        expect(cost.statements).toBeLessThanOrEqual(7);
        expect(cost.global).toBe(0);
    });

    it("costs one statement when the user has no locked chats", async () => {
        const { cost, result } = await measureDb(
            async () => await run(async (ctx) => await ctx.runQuery(gatedKnowledgeFileIds, { userId: "owner-without-locks" })),
        );

        expect(result).toEqual([]);
        expect(cost.statements).toBe(1);
        expect(cost.global).toBe(0);
    });
});
