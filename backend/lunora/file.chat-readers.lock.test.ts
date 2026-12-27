/**
 * The chat-file readers (`getChatFileExtraction`, `getChatFileImageUrl`) answer
 * a grant holder. A file on one of the caller's LOCKED chats is that chat's
 * content, so these readers refuse it unless the request names that chat and
 * carries its valid proof. Each refusal has a positive twin.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mintUnlockProof, newPasscodeEpoch } from "./lib/thread-lock";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { changeMessageFiles } from "./agent/files";
import { cancelChatFileExtraction, getChatFileExtraction, getChatFileImageUrl, retryChatFileExtraction, startReadingAgain } from "./file";
import { EXTRACTION_MESSAGES, STALE_JOB_MS, STALE_PENDING_MS } from "./lib/extraction-reason";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("./lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const SECRET = "test-storage-signing-secret";
const STORAGE_UNAVAILABLE = /ctx\.storage is not available/;
const OWNER = "owner-readers";

let harness: ReturnType<typeof lunoraTest>;
let epoch: string;
let lockedId: string;
let otherLockedId: string;
let openId: string;
let secretFileId: string;
let openFileId: string;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertFile = async (hash: string) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("chatFiles", {
                extractionStatus: "pending",
                filename: `${hash}.txt`,
                hash,
                lastTouchedAt: 1,
                mediaType: "text/plain",
                refcount: 1,
                storageId: `storage-${hash}`,
            }),
    );

const lockedThread = async () =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { createdAt: 1, lockedAt: 2, status: "active", title: "Locked", updatedAt: 3, userId: OWNER });

        await ctx.db.insert("threadPasscodes", {
            createdAt: 1,
            epoch,
            failedAttempts: 0,
            hash: "unused-by-proofs",
            iterations: 1000,
            salt: "unused-by-proofs",
            threadId,
            updatedAt: 1,
            userId: OWNER,
        });

        return threadId;
    });

/** Attaches through the message writer, which records the chat's link to the file. */
const attach = async (threadId: string, fileId: string) =>
    await run(async (ctx) => {
        await ctx.db.insert("messages", {
            fileIds: [fileId],
            message: { content: "attached", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "attached",
            threadId,
            tool: false,
            userId: OWNER,
        });
        await changeMessageFiles(ctx, threadId as Id<"threads">, [], [fileId as Id<"chatFiles">]);
    });

const proofFor = async (threadId: string) => {
    const { proof } = await mintUnlockProof({ epoch, threadId, userId: OWNER }, SECRET, Date.now());

    return proof;
};

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = SECRET;
    harness = lunoraTest(schema as never);
    epoch = newPasscodeEpoch();

    lockedId = await lockedThread();
    otherLockedId = await lockedThread();
    openId = await run(async (ctx) => await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "Open", updatedAt: 3, userId: OWNER }));

    secretFileId = await insertFile("hash-secret");
    openFileId = await insertFile("hash-open");

    await run(async (ctx) => {
        await ctx.db.insert("chatFileAccess", { createdAt: 1, fileId: secretFileId, userId: OWNER });
        await ctx.db.insert("chatFileAccess", { createdAt: 1, fileId: openFileId, userId: OWNER });
    });

    await attach(lockedId, secretFileId);
    await attach(openId, openFileId);
});

describe("getChatFileExtraction and a locked chat's file", () => {
    it("refuses a file on a locked chat with no thread id (negative)", async () => {
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: secretFileId } as never)).resolves.toBeNull();
    });

    it("refuses it when the named chat's proof is missing (negative)", async () => {
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: secretFileId, threadId: lockedId } as never)).resolves.toBeNull();
    });

    it("refuses it when the proof is for another locked chat (negative)", async () => {
        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(otherLockedId) };

        await expect(as(OWNER).query(getChatFileExtraction as never, args as never)).resolves.toBeNull();
    });

    it("serves it to the viewer of its own locked chat with that chat's proof (positive)", async () => {
        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(lockedId) };

        await expect(as(OWNER).query(getChatFileExtraction as never, args as never)).resolves.toEqual({ status: "pending" });
    });

    it("serves a file that is only in an unlocked chat, with no proof (positive)", async () => {
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ status: "pending" });
    });
});

describe("getChatFileImageUrl and a locked chat's file", () => {
    it("refuses a file on a locked chat with no thread id, so no signed URL is issued (negative)", async () => {
        await expect(as(OWNER).query(getChatFileImageUrl as never, { fileId: secretFileId } as never)).resolves.toBeNull();
    });

    it("refuses it when the proof is for another locked chat (negative)", async () => {
        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(otherLockedId) };

        await expect(as(OWNER).query(getChatFileImageUrl as never, args as never)).resolves.toBeNull();
    });

    it("lets the viewer with that chat's proof through to signing (positive)", async () => {
        // The in-memory harness has no `ctx.storage`, so the signing call itself cannot answer. Reaching it at all
        // means the gate admitted the request; the refusals above return null before it.
        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(lockedId) };

        await expect(as(OWNER).query(getChatFileImageUrl as never, args as never)).rejects.toThrow(STORAGE_UNAVAILABLE);
    });
});

const failWith = async (fileId: string, extractionReason: string) =>
    await run(async (ctx) => {
        await ctx.db.patch("chatFiles", fileId, { extractionError: "worded", extractionReason, extractionStatus: "failed" });
    });
const statusOf = async (fileId: string) => {
    const row = await run(async (ctx) => await ctx.db.chatFiles.findFirst({ where: { _id: fileId } }));

    return row.extractionStatus;
};

describe("a failed extraction's reason and its retry", () => {
    it("tells the holder why a document failed, and reads a failure from before reasons existed as a plain failure", async () => {
        await failWith(openFileId, "scanned");
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
            reason: "scanned",
            status: "failed",
        });

        await run(async (ctx) => {
            await ctx.db.patch("chatFiles", openFileId, { extractionReason: null });
        });
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ reason: "failed", status: "failed" });
    });

    it("reads a failed reading again once for a reason that was the reader's, however often it is asked", async () => {
        await failWith(openFileId, "timeout");

        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(true);
        expect(await statusOf(openFileId)).toBe("pending");
        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
    });

    it("does not retry a failure that is the file's (negative)", async () => {
        await failWith(openFileId, "unreadable");

        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
        expect(await statusOf(openFileId)).toBe("failed");
    });

    it("does not retry for someone with no grant on the file (negative)", async () => {
        await failWith(openFileId, "unavailable");

        await expect(as("someone-else").mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
        expect(await statusOf(openFileId)).toBe("failed");
    });

    it("does not retry a file on a locked chat without that chat's proof (negative), and does with it (positive)", async () => {
        await failWith(secretFileId, "timeout");

        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: secretFileId } as never)).resolves.toBe(false);

        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(lockedId) };

        await expect(as(OWNER).mutation(retryChatFileExtraction as never, args as never)).resolves.toBe(true);
    });

    it("puts the failure back when the scheduler refuses, so the chip is not left reading", async () => {
        await failWith(openFileId, "unavailable");

        const refusing = async (ctx: any) => {
            const row = await ctx.db.chatFiles.findFirst({ where: { _id: openFileId } });

            return await startReadingAgain(
                {
                    db: ctx.db,
                    scheduler: {
                        runAfter: () => {
                            throw new Error("queue down");
                        },
                    },
                } as never,
                row,
                Date.now(),
            );
        };

        await expect(run(refusing)).rejects.toThrow("queue down");
        expect(await statusOf(openFileId)).toBe("failed");
    });

    describe("a run that was never scheduled", () => {
        const pendingSince = async (fileId: string, at: number) =>
            await run(async (ctx) => {
                await ctx.db.patch("chatFiles", fileId, { extractionPendingAt: at, extractionStatus: "pending" });
            });

        beforeEach(() => {
            vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("reads as pending for five minutes, then as an unavailable reader", async () => {
            await pendingSince(openFileId, Date.now());

            await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ status: "pending" });

            vi.setSystemTime(Date.now() + STALE_PENDING_MS + 1);

            await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
                reason: "unavailable",
                status: "failed",
            });
        });

        it("never calls a pending row with no stamp stale, and offers Try again for a stale one", async () => {
            vi.setSystemTime(Date.now() + 10 * STALE_PENDING_MS);
            await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ status: "pending" });

            await pendingSince(openFileId, Date.now() - STALE_PENDING_MS - 1);
            await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(true);

            const row = await run(async (ctx) => await ctx.db.chatFiles.findFirst({ where: { _id: openFileId } }));

            expect(row.extractionPendingAt).toBe(Date.now());
        });
    });
});

describe("a file a document job is reading", () => {
    const fileRow = async (fileId: string) => await run(async (ctx) => await ctx.db.chatFiles.findFirst({ where: { _id: fileId } }));
    const jobOn = async (fileId: string, patch: Record<string, unknown> = {}) =>
        await run(async (ctx) => {
            await ctx.db.patch("chatFiles", fileId, { extractionJobId: "job-1", extractionPendingAt: Date.now(), extractionStatus: "processing", ...patch });
        });
    const cancelJobs = () =>
        harness.scheduler.list().filter((job) => String((job as unknown as { functionPath?: string }).functionPath).includes("cancelDocumentJob"));

    beforeEach(() => {
        vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("reports the pages read so far and that it can be stopped, and nothing of the job itself", async () => {
        await jobOn(openFileId);
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
            cancellable: true,
            status: "processing",
        });

        await jobOn(openFileId, { extractionProgress: { pagesDone: 40, pagesTotal: 400, updatedAt: Date.now() } });
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
            cancellable: true,
            progress: { pagesDone: 40, pagesTotal: 400 },
            status: "processing",
        });
    });

    it("offers no stop for a row the parser reads, or one whose job was given up", async () => {
        await run(async (ctx) => await ctx.db.patch("chatFiles", openFileId, { extractionStatus: "processing" }));
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ status: "processing" });

        await jobOn(openFileId, { extractionJobId: "abandoned:job-1" });
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({ status: "processing" });
        await expect(as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
    });

    it("stops only a row a job is reading (row write rules): never a row with no job, one a job completed or failed, or one already stopped", async () => {
        const stop = async () => await as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never);

        // (1) no job id, the parser's read
        await run(async (ctx) => await ctx.db.patch("chatFiles", openFileId, { extractionStatus: "processing" }));
        await expect(stop()).resolves.toBe(false);

        // (3) completed by a job
        await jobOn(openFileId, { extractedText: "the text", extractionStatus: "completed" });
        await expect(stop()).resolves.toBe(false);
        expect(await fileRow(openFileId)).toMatchObject({ extractedText: "the text", extractionStatus: "completed" });

        // (6) failed by a job
        await jobOn(openFileId, { extractionReason: "unreadable", extractionStatus: "failed" });
        await expect(stop()).resolves.toBe(false);
        expect(await fileRow(openFileId)).toMatchObject({ extractionReason: "unreadable", extractionStatus: "failed" });

        // (5) already stopped
        await jobOn(openFileId, { extractionReason: "cancelled", extractionStatus: "failed" });
        await expect(stop()).resolves.toBe(false);
        expect(cancelJobs()).toHaveLength(0);
    });

    it("stops the read: the row fails as cancelled, in the wording the chip shows, and the Worker is told once", async () => {
        await jobOn(openFileId);

        await expect(as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(true);
        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
            reason: "cancelled",
            status: "failed",
        });
        expect(await fileRow(openFileId)).toMatchObject({ extractionError: EXTRACTION_MESSAGES.cancelled, extractionJobId: "job-1" });
        expect(cancelJobs().map((job) => job.args)).toEqual([{ fileId: openFileId, jobId: "job-1", purge: "job" }]);

        // A second press stops nothing and tells no one.
        await expect(as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
        expect(cancelJobs()).toHaveLength(1);
    });

    it("offers Try again after a stop, which starts a new read", async () => {
        await jobOn(openFileId);
        await as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never);

        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(true);
        expect(await fileRow(openFileId)).toMatchObject({ extractionStatus: "pending" });
    });

    it("does not stop a read for someone with no grant on the file (negative)", async () => {
        await jobOn(openFileId);

        await expect(as("someone-else").mutation(cancelChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);
        expect(await fileRow(openFileId)).toMatchObject({ extractionStatus: "processing" });
        expect(cancelJobs()).toHaveLength(0);
    });

    it("does not stop the read of a locked chat's file without that chat's proof (negative), and does with it (positive)", async () => {
        await jobOn(secretFileId);

        await expect(as(OWNER).mutation(cancelChatFileExtraction as never, { fileId: secretFileId } as never)).resolves.toBe(false);
        expect(await fileRow(secretFileId)).toMatchObject({ extractionStatus: "processing" });

        const args = { fileId: secretFileId, threadId: lockedId, unlockProof: await proofFor(lockedId) };

        await expect(as(OWNER).mutation(cancelChatFileExtraction as never, args as never)).resolves.toBe(true);
    });

    it("never calls a job that keeps reporting stalled, however long it runs, and offers Try again for one that went quiet", async () => {
        await jobOn(openFileId, { extractionPendingAt: Date.now() });
        vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
        await jobOn(openFileId, { extractionProgress: { pagesDone: 9, pagesTotal: 90, updatedAt: Date.now() - 1000 } });

        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toMatchObject({ status: "processing" });
        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(false);

        vi.setSystemTime(Date.now() + STALE_JOB_MS + 1);

        await expect(as(OWNER).query(getChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toEqual({
            reason: "unavailable",
            status: "failed",
        });
        await expect(as(OWNER).mutation(retryChatFileExtraction as never, { fileId: openFileId } as never)).resolves.toBe(true);
        expect(await fileRow(openFileId)).toMatchObject({ extractionPendingAt: Date.now(), extractionStatus: "pending" });
        // The retry asks the flag for the person who asked.
        const scheduled = harness.scheduler
            .list()
            .filter((job) => String((job as unknown as { functionPath?: string }).functionPath).includes("extractDocumentText"));

        expect(scheduled.at(-1)?.args).toMatchObject({ fileId: openFileId, userId: OWNER });
    });
});
