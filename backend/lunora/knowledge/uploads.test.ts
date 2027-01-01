/**
 * The finalize of a `knowledge` upload, the reservation that counts it until then, and the reap of one nobody finalized.
 * The key is the file itself once a row names it, so every delete here is
 * checked against what it must keep.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sessionOf } from "../../test/signed-in";
import { internal } from "../_generated/internal";
import { getUserAuthFlagsQuery } from "../auth/functions";
import { getSessionOrganizationForCap } from "../auth/session-organization";
import { finalizeStagedUploadFile, takeStagedUpload } from "../lib/chat-upload";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_EXPIRED, CHAT_UPLOAD_TOO_LARGE, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "../lib/chat-upload-codes";
import { stagingKeyFor, uploadStatePrefixFor } from "../lib/chat-upload-staging";
import { finalizeStagedReferenceMedia } from "../lib/reference-media-upload";
import schema from "../schema";
import { MAX_FILE_SIZE } from "../vault/lib/file-constants";
import { eraseKnowledgeForUser } from "./gdpr";
import { assertKnowledgeQuota, KNOWLEDGE_QUOTA, KNOWLEDGE_QUOTA_EXCEEDED } from "./quota";
import {
    discardUnclaimedUpload,
    finalizeUploadedDocument,
    findUploadedDocument,
    insertUploadedDocument,
    knowledgeUploadAllowance,
    reapKnowledgeUpload,
    reserveKnowledgeUpload,
    sweepKnowledgeUploadReservations,
} from "./uploads";

const ALICE = "user-alice";
const BOB = "user-bob";
const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";
const KEY = `knowledge/${ALICE}/${UPLOAD}`;
const STATE_KEY = `${uploadStatePrefixFor(ALICE)}${UPLOAD}.json`;
const PDF = new TextEncoder().encode("%PDF-1.7\nbody");

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

/** The reservation the route writes at the TUS create. Every test starts with ALICE's upload reserved. */
const reserve = async (extra: Record<string, unknown> = {}) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeUploadReservations", { bytes: PDF.byteLength, createdAt: Date.now(), uploadId: UPLOAD, userId: ALICE, ...extra }),
    );

const reservations = async (): Promise<Record<string, unknown>[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("knowledgeUploadReservations").collect());

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    await reserve();
});

afterEach(() => {
    harness.close();
});

/** An internal function is called from another, as in production. */
const runInternal = async (kind: "runMutation" | "runQuery", procedure: unknown, args: Record<string, unknown>): Promise<unknown> =>
    await harness.run(async (ctx: any) => await ctx[kind](procedure, args));

/** The finalize's runners over the harness, by the function path each reference names. */
const FUNCTIONS: Record<string, unknown> = {
    [(internal.auth.functions.getUserAuthFlagsQuery as { __lunoraRef: string }).__lunoraRef]: getUserAuthFlagsQuery,
    [(internal.auth.session_organization.getSessionOrganizationForCap as { __lunoraRef: string }).__lunoraRef]: getSessionOrganizationForCap,
    [(internal.knowledge.uploads.discardUnclaimedUpload as { __lunoraRef: string }).__lunoraRef]: discardUnclaimedUpload,
    [(internal.knowledge.uploads.findUploadedDocument as { __lunoraRef: string }).__lunoraRef]: findUploadedDocument,
    [(internal.knowledge.uploads.insertUploadedDocument as { __lunoraRef: string }).__lunoraRef]: insertUploadedDocument,
};

interface Stored {
    bytes?: Uint8Array;
    contentType?: string;
    purpose?: string;
    size?: number;
}

/** The request's sign-in: ALICE's own web session unless a test names another. */
const setup = (stored?: Record<string, Stored>, identity?: () => Promise<Record<string, unknown> | null>) => {
    const objects = new Map(
        Object.entries(stored ?? { [KEY]: {} }).map(([key, { bytes = PDF, contentType = "application/pdf", purpose = "knowledge", size }]) => [
            key,
            { bytes, contentType, purpose, size: size ?? bytes.byteLength },
        ]),
    );
    const storage = {
        delete: async (key: string) => {
            objects.delete(key);
        },
        download: async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const object = objects.get(key);

            if (!object) {
                return null;
            }

            const { length = object.bytes.byteLength, offset = 0 } = options?.range ?? {};

            return { body: new Blob([new Uint8Array(object.bytes.slice(offset, offset + length))]).stream(), etag: "etag", size: object.size };
        },
        head: async (key: string) => {
            const object = objects.get(key);

            return object
                ? { customMetadata: { purpose: object.purpose }, etag: "etag", httpMetadata: { contentType: object.contentType }, size: object.size }
                : null;
        },
    };
    const run =
        (kind: "runMutation" | "runQuery") =>
        async (reference: { __lunoraRef: string }, args: Record<string, unknown>): Promise<unknown> =>
            await runInternal(kind, FUNCTIONS[reference.__lunoraRef], args);
    const ownSignIn = async () => {
        return { sessionId: await sessionOf(harness, ALICE) };
    };
    const auth = { getIdentity: identity ?? ownSignIn };
    const ctx = { auth, runMutation: run("runMutation"), runQuery: run("runQuery"), storage } as never;

    return { ctx, objects };
};

const finalize = async (
    ctx: never,
    input: { collectionId?: string; filename?: string; relativePath?: string; uploadId?: string } = {},
    caller: { tier?: "free" | "premium"; userId?: string } = {},
) =>
    await finalizeUploadedDocument(ctx, { tier: caller.tier ?? "free", userId: caller.userId ?? ALICE }, {
        filename: "report.pdf",
        uploadId: UPLOAD,
        ...input,
    } as never);

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
    try {
        await promise;
    } catch (error) {
        const { code, data } = error as { code?: string; data?: { code?: string } };

        return data?.code ?? code;
    }

    return undefined;
};

const rows = async (): Promise<Record<string, unknown>[]> => await harness.run(async (ctx: any) => await ctx.db.query("knowledgeFiles").collect());

const jobsFor = (reference: unknown) => harness.scheduler.list().filter((job) => job.functionPath === (reference as { __lunoraRef: string }).__lunoraRef);

const deletedKeys = () => jobsFor(internal.lib.storage_cleanup.deleteObjects).flatMap((job) => job.args.keys as string[]);

const addRow = async (row: Record<string, unknown>) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", { createdAt: 1, mimeType: "text/plain", name: "x", size: 1, status: "indexed", userId: ALICE, ...row }),
    );

describe(finalizeUploadedDocument, () => {
    it("inserts a row naming the uploaded object, with R2's type and size, and schedules its ingestion", async () => {
        const { ctx } = setup();
        const id = await finalize(ctx, { relativePath: String.raw`../docs\report.pdf` });

        expect(await rows()).toEqual([
            expect.objectContaining({
                _id: id,
                mimeType: "application/pdf",
                name: "report.pdf",
                relativePath: "docs/report.pdf",
                size: PDF.byteLength,
                status: "pending",
                storageKey: KEY,
                userId: ALICE,
            }),
        ]);
        expect(jobsFor(internal.knowledge.ingest.ingestFile).map((job) => job.args)).toEqual([{ knowledgeFileId: id, userId: ALICE }]);
        expect(deletedKeys()).toEqual([]);
    });

    it("stores the name trimmed", async () => {
        const { ctx } = setup();

        await finalize(ctx, { filename: "  report.pdf " });

        expect(await rows()).toEqual([expect.objectContaining({ name: "report.pdf" })]);
    });

    it.each([
        ["a blank name", " ".repeat(3)],
        ["a name over 255 characters", `${"a".repeat(252)}.pdf`],
    ])("refuses %s, and keeps the upload for a retry", async (_, filename) => {
        const { ctx, objects } = setup();

        expect(await codeOf(finalize(ctx, { filename }))).toBe("BAD_REQUEST");
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([]);
        expect(objects.has(KEY)).toBe(true);
    });

    it("refuses a guest before looking at the upload", async () => {
        const guestId = (await harness.run(
            async (inner: any) =>
                await inner.db.insert("user", { createdAt: 1, email: "guest@example.com", emailVerified: false, isAnonymous: true, name: "G", updatedAt: 1 }),
        )) as string;
        const key = stagingKeyFor(guestId, UPLOAD, "knowledge");
        const { ctx, objects } = setup({ [key]: {} });

        expect(await codeOf(finalize(ctx, {}, { userId: guestId }))).toBe("FORBIDDEN");
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([]);
        expect(objects.has(key)).toBe(true);
    });

    it("answers a repeated finalize with the same file, and keeps the object", async () => {
        const { ctx, objects } = setup();
        const first = await finalize(ctx);

        expect(await reservations()).toEqual([]);
        expect(await finalize(ctx)).toBe(first);
        expect(await rows()).toHaveLength(1);
        expect(jobsFor(internal.knowledge.ingest.ingestFile)).toHaveLength(1);
        expect(deletedKeys()).toEqual([]);
        expect(objects.has(KEY)).toBe(true);
    });

    it("answers a finalize that lost the race with the winner's file, before the quota its file counts against", async () => {
        const id = await addRow({ size: KNOWLEDGE_QUOTA.free.maxBytes, storageKey: KEY });

        await expect(
            runInternal("runMutation", insertUploadedDocument, {
                mimeType: "application/pdf",
                name: "report.pdf",
                size: PDF.byteLength,
                storageKey: KEY,
                tier: "free",
                uploadId: UPLOAD,
                userId: ALICE,
            }),
        ).resolves.toBe(id);
        expect(await rows()).toHaveLength(1);
    });

    it.each([
        ["an empty file", { bytes: new Uint8Array(0) }, undefined],
        ["a file over 5 MB", { size: MAX_FILE_SIZE + 1 }, CHAT_UPLOAD_TOO_LARGE],
        ["a type the knowledge base does not read", { contentType: "image/png" }, CHAT_UPLOAD_UNSUPPORTED_TYPE],
        ["an object of another purpose", { purpose: "chat" }, CHAT_UPLOAD_UNSUPPORTED_TYPE],
        ["bytes that are not the declared type", { bytes: new TextEncoder().encode("MZ not a pdf") }, CHAT_UPLOAD_CONTENT_MISMATCH],
        ["binary bytes declared as text", { bytes: new Uint8Array([65, 0, 66]), contentType: "text/plain" }, CHAT_UPLOAD_CONTENT_MISMATCH],
    ])("refuses %s, and deletes it", async (_, stored, code) => {
        const { ctx } = setup({ [KEY]: stored });

        expect(await codeOf(finalize(ctx))).toBe(code ?? "BAD_REQUEST");
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });

    it("takes a file of exactly 5 MB", async () => {
        const bytes = new Uint8Array(MAX_FILE_SIZE);

        bytes.set(PDF);

        const { ctx } = setup({ [KEY]: { bytes } });

        await expect(finalize(ctx)).resolves.toBeDefined();
        expect(deletedKeys()).toEqual([]);
    });

    it("refuses past the quota, measured by R2's size, and deletes the upload", async () => {
        const { ctx } = setup();

        await addRow({ size: KNOWLEDGE_QUOTA.free.maxBytes - PDF.byteLength + 1 });

        expect(await codeOf(finalize(ctx))).toBe(KNOWLEDGE_QUOTA_EXCEEDED);
        expect(await rows()).toHaveLength(1);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });

    it("refuses another person's collection, and deletes the upload", async () => {
        const { ctx } = setup();
        const collectionId = await harness.run(
            async (inner: any) => await inner.db.insert("knowledgeCollections", { createdAt: 1, name: "theirs", updatedAt: 1, userId: BOB }),
        );

        expect(await codeOf(finalize(ctx, { collectionId }))).toBe("NOT_FOUND");
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });

    it("deletes the upload when the row cannot be written", async () => {
        const { ctx } = setup();
        const failure = new Error("shard unavailable");
        const runners = ctx as unknown as { runMutation: (reference: { __lunoraRef: string }, args: Record<string, unknown>) => Promise<unknown> };
        const run = runners.runMutation;

        runners.runMutation = async (reference, args) => {
            if (FUNCTIONS[reference.__lunoraRef] === insertUploadedDocument) {
                throw failure;
            }

            return await run(reference, args);
        };

        await expect(finalize(ctx)).rejects.toBe(failure);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });

    it("keeps the object when the insert landed but its answer was lost", async () => {
        const { ctx } = setup();
        const failure = new Error("connection lost");
        const runners = ctx as unknown as { runMutation: (reference: { __lunoraRef: string }, args: Record<string, unknown>) => Promise<unknown> };
        const run = runners.runMutation;

        runners.runMutation = async (reference, args) => {
            const answer = await run(reference, args);

            if (FUNCTIONS[reference.__lunoraRef] === insertUploadedDocument) {
                throw failure;
            }

            return answer;
        };

        await expect(finalize(ctx)).rejects.toBe(failure);
        expect(await rows()).toHaveLength(1);
        expect(deletedKeys()).toEqual([]);
    });

    it.each([
        ["an id that is not an upload's", "../chosen"],
        ["a batch import's UUID", "0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f"],
        ["an id nothing was uploaded under", "bcdefghijklmnopqrstuv"],
    ])("answers %s as expired, and deletes nothing", async (_, uploadId) => {
        const { ctx } = setup({ [`knowledge/${ALICE}/0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f`]: {} });

        expect(await codeOf(finalize(ctx, { uploadId }))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(deletedKeys()).toEqual([]);
    });

    it("never reaches another person's upload", async () => {
        const { ctx, objects } = setup();

        expect(await codeOf(finalize(ctx, {}, { userId: BOB }))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(deletedKeys()).toEqual([]);
        expect(objects.has(KEY)).toBe(true);
    });

    it("does not take a chat or reference-media upload, which stay where they are", async () => {
        const chat = stagingKeyFor(ALICE, UPLOAD);
        const media = stagingKeyFor(ALICE, UPLOAD, "reference-media");
        const { ctx, objects } = setup({ [chat]: { purpose: "chat" }, [media]: { purpose: "reference-media" } });

        expect(await codeOf(finalize(ctx))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(deletedKeys()).toEqual([]);
        expect([...objects.keys()]).toEqual([chat, media]);
    });
});

describe("the other finalizes, given a knowledge upload", () => {
    it.each([
        ["the chat finalize", async (ctx: never) => await finalizeStagedUploadFile(ctx, ALICE, { filename: "report.pdf", uploadId: UPLOAD })],
        [
            "the vault and feedback take",
            async (ctx: never) =>
                await takeStagedUpload(
                    ctx,
                    ALICE,
                    UPLOAD,
                    () => MAX_FILE_SIZE,
                    async () => true,
                ),
        ],
        ["the reference-media finalize", async (ctx: never) => await finalizeStagedReferenceMedia(ctx, ALICE, { filename: "report.pdf", uploadId: UPLOAD })],
    ])("%s answers expired and leaves the object", async (_, run) => {
        const { ctx, objects } = setup();

        expect(await codeOf(run(ctx))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(objects.has(KEY)).toBe(true);
    });
});

describe("who reads a finalized upload", () => {
    const LARGE = MAX_FILE_SIZE + 1;
    /** The reservation of a create that found the jobs path open. */
    const openToJobs = async (bytes: number) => {
        await harness.run(async (ctx: any) => {
            const [reservation] = await ctx.db.query("knowledgeUploadReservations").collect();

            await ctx.db.patch("knowledgeUploadReservations", reservation._id, { bytes, jobs: true });
        });
    };
    /** An upload whose object says it is `size` bytes; only a file that is read needs real bytes of that length. */
    const large = (size: number) => {
        const bytes = new Uint8Array(LARGE);

        bytes.set(PDF);

        return setup({ [KEY]: { bytes, size } }).ctx;
    };
    const startJobs = () =>
        jobsFor(internal.lib.job_after_commit.sendCommittedJob).filter(
            (job) =>
                (job.args.message as { functionPath: string }).functionPath ===
                (internal.knowledge.extraction_jobs.startKnowledgeJob as { __lunoraRef: string }).__lunoraRef,
        );

    it("gives a file over 5 MB to a document job when the create found the path open, and schedules no ingestion", async () => {
        await openToJobs(LARGE);

        const id = await finalize(large(LARGE), {}, { tier: "premium" });

        expect(await rows()).toEqual([
            expect.objectContaining({
                _id: id,
                ingestFileRef: `knowledge:${ALICE}:${String(id)}`,
                ingestJobId: expect.any(String),
                size: LARGE,
                status: "pending",
                storageKey: KEY,
            }),
        ]);
        expect(startJobs()).toHaveLength(1);
        expect(jobsFor(internal.knowledge.ingest.ingestFile)).toEqual([]);
        expect(await reservations()).toEqual([]);
    });

    it("keeps a file of up to 5 MB on the parser even so", async () => {
        await openToJobs(PDF.byteLength);

        await finalize(setup().ctx);

        const [row] = await rows();

        expect(row).not.toHaveProperty("ingestJobId");
        expect(jobsFor(internal.knowledge.ingest.ingestFile)).toHaveLength(1);
        expect(startJobs()).toEqual([]);
    });

    it("refuses a file over 5 MB whose create found the path closed, and deletes it", async () => {
        expect(await codeOf(finalize(large(LARGE), {}, { tier: "premium" }))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });

    it("refuses a file over the job path's 2 GiB, and deletes it", async () => {
        await openToJobs(2 * 1024 * 1024 * 1024 + 1);

        expect(await codeOf(finalize(large(2 * 1024 * 1024 * 1024 + 1), {}, { tier: "premium" }))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(await rows()).toEqual([]);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });
});

describe("discardUnclaimedUpload", () => {
    const reap = async () => await runInternal("runMutation", discardUnclaimedUpload, { uploadId: UPLOAD, userId: ALICE });

    it("deletes an upload no row names, its upload state and its reservation, whether or not the object is still there", async () => {
        await reap();

        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
        expect(await reservations()).toEqual([]);

        // The delete itself is a no-op for a missing key (R2), so a second reap is harmless.
        await expect(reap()).resolves.toBeNull();
    });

    it("keeps an upload a row names", async () => {
        await addRow({ storageKey: KEY });
        await reap();

        expect(deletedKeys()).toEqual([]);
        expect(await reservations()).toEqual([]);
    });

    it("does not count another person's row as the claim", async () => {
        await addRow({ storageKey: KEY, userId: BOB });
        await reap();

        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });
});

describe("a finalize after the upload was discarded", () => {
    it("is refused as expired and writes no row, even with the object still there", async () => {
        const { ctx } = setup();

        await runInternal("runMutation", discardUnclaimedUpload, { uploadId: UPLOAD, userId: ALICE });

        expect(await codeOf(finalize(ctx))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(await rows()).toEqual([]);
    });

    it("is refused by the insert when the discard came after the object was checked", async () => {
        const { ctx, objects } = setup();
        const runners = ctx as unknown as { runMutation: (reference: { __lunoraRef: string }, args: Record<string, unknown>) => Promise<unknown> };
        const run = runners.runMutation;

        runners.runMutation = async (reference, args) => {
            if (FUNCTIONS[reference.__lunoraRef] === insertUploadedDocument) {
                await runInternal("runMutation", discardUnclaimedUpload, { uploadId: UPLOAD, userId: ALICE });
            }

            return await run(reference, args);
        };

        expect(await codeOf(finalize(ctx))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(await rows()).toEqual([]);
        expect(objects.has(KEY)).toBe(true);
        expect(deletedKeys()).toContain(KEY);
    });
});

describe("the quota with uploads under way", () => {
    const add = async (bytes: number) => await harness.run(async (ctx: any) => await assertKnowledgeQuota(ctx, ALICE, "free", { bytes, files: 1 }));
    const take = async (bytes: number, uploadId = "bcdefghijklmnopqrstuv") =>
        await runInternal("runMutation", reserveKnowledgeUpload, { bytes, tier: "free", uploadId, userId: ALICE });

    it("counts a reservation's declared bytes against every add", async () => {
        const left = KNOWLEDGE_QUOTA.free.maxBytes - PDF.byteLength;

        await expect(add(left)).resolves.toBeUndefined();
        expect(await codeOf(add(left + 1))).toBe(KNOWLEDGE_QUOTA_EXCEEDED);
        await expect(runInternal("runQuery", knowledgeUploadAllowance, { tier: "free", userId: ALICE })).resolves.toStrictEqual({
            bytes: left,
            files: KNOWLEDGE_QUOTA.free.maxFiles - 1,
        });
    });

    it("reserves what still fits, and drops an upload that no longer does", async () => {
        await expect(take(KNOWLEDGE_QUOTA.free.maxBytes - PDF.byteLength)).resolves.toBe(true);
        await expect(take(1, "cdefghijklmnopqrstuvw")).resolves.toBe(false);
        expect(await reservations()).toHaveLength(2);
        expect(deletedKeys()).toEqual([`knowledge/${ALICE}/cdefghijklmnopqrstuvw`, `${uploadStatePrefixFor(ALICE)}cdefghijklmnopqrstuvw.json`]);
    });

    it("does not count an upload against itself when it is finalized", async () => {
        const { ctx } = setup();

        await addRow({ size: KNOWLEDGE_QUOTA.free.maxBytes - PDF.byteLength });

        await expect(finalize(ctx)).resolves.toBeDefined();
    });
});

describe("reapKnowledgeUpload", () => {
    const HOUR = 60 * 60 * 1000;
    const NOW = 1_800_000_000_000;

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const run = async (createdAt: number, writtenAt: number | undefined) => {
        const runAfter = vi.fn(async () => "job");
        const runMutation = vi.fn(async () => null);
        const head = vi.fn(async () => (writtenAt === undefined ? null : { uploaded: new Date(writtenAt) }));
        const args = { createdAt, uploadId: UPLOAD, userId: ALICE };

        await (reapKnowledgeUpload as unknown as { handler: (context: unknown, input: unknown) => Promise<null> }).handler(
            { runMutation, scheduler: { runAfter }, storage: { head } },
            args,
        );

        return { args, head, runAfter, runMutation };
    };

    it("looks again in an hour while the upload was written within the hour", async () => {
        const { args, head, runAfter, runMutation } = await run(NOW - 3 * HOUR, NOW - HOUR + 60_000);

        expect(head).toHaveBeenCalledExactlyOnceWith(STATE_KEY);
        expect(runAfter).toHaveBeenCalledExactlyOnceWith(HOUR, internal.knowledge.uploads.reapKnowledgeUpload, args, { shardKey: ALICE });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it.each([
        ["sat untouched for an hour", 3, NOW - HOUR - 60_000],
        ["has no upload state left", 3, undefined],
        ["is a day old, however lately it moved", 25, NOW],
    ])("discards an upload that %s", async (_, hoursOld, writtenAt) => {
        const { runAfter, runMutation } = await run(NOW - hoursOld * HOUR, writtenAt);

        expect(runMutation).toHaveBeenCalledExactlyOnceWith(internal.knowledge.uploads.discardUnclaimedUpload, { uploadId: UPLOAD, userId: ALICE });
        expect(runAfter).not.toHaveBeenCalled();
    });
});

describe("the backstop for a lost reap", () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("discards reservations over 25 hours old, and leaves the younger ones", async () => {
        await reserve({ createdAt: Date.now() - 25 * 60 * 60 * 1000 - 60_000, uploadId: "bcdefghijklmnopqrstuv" });

        await expect(runInternal("runMutation", sweepKnowledgeUploadReservations, {})).resolves.toStrictEqual({ discarded: 1 });
        expect(await reservations()).toEqual([expect.objectContaining({ uploadId: UPLOAD })]);
        expect(deletedKeys()).toEqual([`knowledge/${ALICE}/bcdefghijklmnopqrstuv`, `${uploadStatePrefixFor(ALICE)}bcdefghijklmnopqrstuv.json`]);
    });
});

describe("account erasure with an upload under way", () => {
    it("removes the reservation and deletes what was uploaded", async () => {
        await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, ALICE));

        expect(await reservations()).toEqual([]);
        expect(deletedKeys()).toEqual([KEY, STATE_KEY]);
    });
});

describe("an upload finalized from a sign-in not the owner's own", () => {
    const flagOf = async () => {
        const [row] = (await rows()) as { addedByOthersAt?: number }[];

        return row?.addedByOthersAt;
    };

    it("flags the row for an admin acting as the owner", async () => {
        expect.assertions(1);

        const impersonated = async () => {
            const sessionId = await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("session", {
                        createdAt: 1,
                        expiresAt: Date.UTC(9000, 0),
                        impersonatedBy: "admin-1",
                        token: "t",
                        updatedAt: 1,
                        userId: ALICE,
                    }),
            );

            return { sessionId };
        };

        await finalize(setup(undefined, impersonated).ctx);

        await expect(flagOf()).resolves.toStrictEqual(expect.any(Number));
    });

    it("flags the row for a sign-in that cannot be confirmed, and not for the owner's own", async () => {
        expect.assertions(2);

        await finalize(setup(undefined, async () => null).ctx);
        await expect(flagOf()).resolves.toStrictEqual(expect.any(Number));

        await harness.run(async (ctx: any) => {
            const flagged = await ctx.db.query("knowledgeFiles").collect();

            for (const row of flagged) {
                await ctx.db.delete("knowledgeFiles", row._id);
            }
        });
        await reserve();
        await finalize(setup().ctx);
        await expect(flagOf()).resolves.toBeUndefined();
    });
});
