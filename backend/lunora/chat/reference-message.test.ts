/**
 * A `msg:<messageId>:<partIndex>` reference names an image of the request's own chat. The server resolves it from its own rows
 * (`chat/reference-message.ts`): a message of another chat, a part that is not there, a message that is not finished, a file that is
 * blocked or not an image, and a pairing that drifted are all refused; a valid one yields the chat file's stored key.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { loadChatFiles, stampReferenceIds } from "./lib/message-reference-ids";
import { holdReferenceChatOnShard } from "./reference-gate";
import { isMessageReferenceKind, messageReferenceKeys, parseMessageReference, splitReferences } from "./reference-message";

const OWNER = "message-reference-owner";
const KEY_A = "agent-files/aaaa/00000000-0000-4000-8000-000000000001";
const KEY_B = "agent-files/bbbb/00000000-0000-4000-8000-000000000002";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let otherThreadId: string;
let fileA: string;
let fileB: string;
let blockedFile: string;
let textFile: string;
let imageMessage: string;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const insertThread = async (extra: Record<string, unknown> = {}) =>
    await run(async (ctx) => (await ctx.db.insert("threads", { status: "active", title: "Chat", userId: OWNER, ...extra })) as string);

const insertFile = async (storageId: string, extra: Record<string, unknown> = {}) =>
    await run(
        async (ctx) =>
            (await ctx.db.insert("chatFiles", {
                hash: storageId,
                lastTouchedAt: 1,
                mediaType: "image/png",
                refcount: 1,
                storageId,
                ...extra,
            })) as string,
    );

const insertMessage = async (inThread: string, { content, fileIds, status = "success" }: { content: unknown[]; fileIds?: string[]; status?: string }) =>
    await run(
        async (ctx) =>
            (await ctx.db.insert("messages", {
                fileIds,
                message: { content, role: "assistant" },
                order: 1,
                status,
                stepOrder: 1,
                threadId: inThread,
                tool: false,
                userId: OWNER,
            })) as string,
    );

const imagePart = (key: string) => {
    return { data: `storage:${key}`, mediaType: "image/png", type: "file" };
};

const keysFor = async (references: { messageId: string; partIndex: number }[], inThread = threadId) =>
    (await run(async (ctx) => await ctx.runQuery(messageReferenceKeys as never, { references, threadId: inThread }))) as { keys: string[]; refused: boolean };

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await insertThread();
    otherThreadId = await insertThread();
    fileA = await insertFile(KEY_A, { nsfwStatus: "safe" });
    fileB = await insertFile(KEY_B);
    blockedFile = await insertFile("agent-files/cccc/00000000-0000-4000-8000-000000000003", { nsfwStatus: "blocked" });
    textFile = await insertFile("agent-files/dddd/00000000-0000-4000-8000-000000000004", { mediaType: "text/plain" });
    imageMessage = await insertMessage(threadId, { content: [imagePart(KEY_A), imagePart(KEY_B)], fileIds: [fileA, fileB] });
});

describe("the kind", () => {
    it("parses an id and a position, and nothing else", () => {
        expect(parseMessageReference("msg:abc-1_2:3")).toEqual({ messageId: "abc-1_2", partIndex: 3 });
        expect(isMessageReferenceKind("msg:abc:-1")).toBe(true);

        for (const id of ["msg:abc:-1", "msg:abc:1.5", "msg:abc:", "msg::1", "msg:a:b:1", "msg:abc:1234", "file:abc", `msg:${"a".repeat(200)}:0`]) {
            expect(parseMessageReference(id)).toBeNull();
        }
    });
});

describe("splitting a request's references", () => {
    it("refuses the same image named twice, and keeps different positions and messages apart", () => {
        expect(splitReferences(["msg:abc:0", "msg:abc:0"], ["", ""])).toBeNull();
        expect(splitReferences(["msg:abc:0", "file:x", "msg:abc:0"], ["", "u", ""])).toBeNull();
        expect(splitReferences(["msg:abc:0", "msg:abc:1", "msg:def:0"], ["", "", ""])?.messages).toHaveLength(3);
    });
});

describe("a message reference's part", () => {
    it("counts media parts only: a text part before the image does not move its place", async () => {
        const withText = await insertMessage(threadId, {
            content: [{ text: "Here you go", type: "text" }, imagePart(KEY_A), { text: "and", type: "text" }, imagePart(KEY_B)],
            fileIds: [fileA, fileB],
        });

        await expect(keysFor([{ messageId: withText, partIndex: 0 }])).resolves.toEqual({ keys: [KEY_A], refused: false });
        await expect(keysFor([{ messageId: withText, partIndex: 1 }])).resolves.toEqual({ keys: [KEY_B], refused: false });
        await expect(keysFor([{ messageId: withText, partIndex: 2 }])).resolves.toMatchObject({ refused: true });
    });

    it("serves an image-typed part and a part an older row stored as a signed URL", async () => {
        const typed = await insertMessage(threadId, { content: [{ image: `storage:${KEY_A}`, mediaType: "image/png", type: "image" }], fileIds: [fileA] });
        const signed = await insertMessage(threadId, {
            content: [{ data: `https://files.test/${KEY_B}?sig=abc`, mediaType: "image/png", type: "file" }],
            fileIds: [fileB],
        });

        await expect(keysFor([{ messageId: typed, partIndex: 0 }])).resolves.toEqual({ keys: [KEY_A], refused: false });
        await expect(keysFor([{ messageId: signed, partIndex: 0 }])).resolves.toEqual({ keys: [KEY_B], refused: false });
    });

    it("refuses a part stored as a URL that names another object than its file's", async () => {
        const elsewhere = await insertMessage(threadId, {
            content: [{ data: `https://files.test/${KEY_B}?sig=abc`, mediaType: "image/png", type: "file" }],
            fileIds: [fileA],
        });

        await expect(keysFor([{ messageId: elsewhere, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
    });
});

describe("a message reference's stored key", () => {
    it("returns the chat file's key for each reference, in order", async () => {
        await expect(
            keysFor([
                { messageId: imageMessage, partIndex: 1 },
                { messageId: imageMessage, partIndex: 0 },
            ]),
        ).resolves.toEqual({ keys: [KEY_B, KEY_A], refused: false });
    });

    it("serves a file the screening never judged, and refuses one it has not cleared", async () => {
        await expect(keysFor([{ messageId: imageMessage, partIndex: 1 }])).resolves.toMatchObject({ refused: false });

        for (const nsfwStatus of ["blocked", "pending", "checking", "failed"]) {
            const file = await insertFile(`agent-files/e${nsfwStatus}/00000000-0000-4000-8000-000000000005`, { nsfwStatus });
            const message = await insertMessage(threadId, {
                content: [imagePart(`agent-files/e${nsfwStatus}/00000000-0000-4000-8000-000000000005`)],
                fileIds: [file],
            });

            await expect(keysFor([{ messageId: message, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        }
    });

    it("refuses a message of another chat, even one the caller owns", async () => {
        const elsewhere = await insertMessage(otherThreadId, { content: [imagePart(KEY_A)], fileIds: [fileA] });

        await expect(keysFor([{ messageId: elsewhere, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        await expect(keysFor([{ messageId: imageMessage, partIndex: 0 }], otherThreadId)).resolves.toMatchObject({ refused: true });
    });

    it("refuses a part that is not there: past the end, negative, fractional", async () => {
        for (const partIndex of [2, 99, -1, 0.5]) {
            await expect(keysFor([{ messageId: imageMessage, partIndex }])).resolves.toMatchObject({ refused: true });
        }
    });

    it("refuses a message that is missing, malformed, not finished, or without files", async () => {
        const streaming = await insertMessage(threadId, { content: [imagePart(KEY_A)], fileIds: [fileA], status: "pending" });
        const noFiles = await insertMessage(threadId, { content: [{ text: "hi", type: "text" }] });

        await expect(keysFor([{ messageId: streaming, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        await expect(keysFor([{ messageId: noFiles, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        await expect(keysFor([{ messageId: "not-a-real-id", partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        await run(async (ctx) => await ctx.db.delete("messages", imageMessage));
        await expect(keysFor([{ messageId: imageMessage, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
    });

    it("refuses a file that is blocked, not an image, or being discarded", async () => {
        const message = await insertMessage(threadId, {
            content: [imagePart("agent-files/cccc/00000000-0000-4000-8000-000000000003"), imagePart("agent-files/dddd/00000000-0000-4000-8000-000000000004")],
            fileIds: [blockedFile, textFile],
        });
        const gone = await insertFile("agent-files/ffff/00000000-0000-4000-8000-000000000006", { discardingAt: 5 });
        const goneMessage = await insertMessage(threadId, { content: [imagePart("agent-files/ffff/00000000-0000-4000-8000-000000000006")], fileIds: [gone] });

        await expect(keysFor([{ messageId: message, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
        await expect(keysFor([{ messageId: message, partIndex: 1 }])).resolves.toMatchObject({ refused: true });
        await expect(keysFor([{ messageId: goneMessage, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
    });

    it("refuses a part whose object is not the paired file's, instead of guessing", async () => {
        const drifted = await insertMessage(threadId, { content: [imagePart(KEY_B)], fileIds: [fileA] });

        await expect(keysFor([{ messageId: drifted, partIndex: 0 }])).resolves.toMatchObject({ refused: true });
    });

    it("refuses every reference when one is refused, and a chat that is being deleted", async () => {
        await expect(
            keysFor([
                { messageId: imageMessage, partIndex: 0 },
                { messageId: imageMessage, partIndex: 5 },
            ]),
        ).resolves.toMatchObject({ keys: [], refused: true });

        const going = await insertThread({ deletingAt: 5 });
        const goingMessage = await insertMessage(going, { content: [imagePart(KEY_A)], fileIds: [fileA] });

        await expect(keysFor([{ messageId: goingMessage, partIndex: 0 }], going)).resolves.toMatchObject({ refused: true });
    });
});

describe("the chat of a message reference is held like the chat of any reference (the job's recheck)", () => {
    let requestSeq = 0;

    const holdFor = async (inThread: string, userId: string, requestedAt: number) => {
        requestSeq += 1;

        return (await run(
            async (ctx) =>
                await ctx.runMutation(holdReferenceChatOnShard as never, {
                    requestedAt,
                    requestId: `msg-hold-${String(requestSeq)}`,
                    threadId: inThread,
                    userId,
                }),
        )) as { claimedAt?: number; held: boolean };
    };

    it("takes a claim on an unlocked chat the caller may read, which keeps a lock from landing while the bytes are read", async () => {
        const { claimedAt, held } = await holdFor(threadId, OWNER, 1);

        expect(held).toBe(true);
        expect(claimedAt).toEqual(expect.any(Number));
    });

    it("refuses a chat locked after the request, though the reference itself still resolves", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: 5 }));

        await expect(keysFor([{ messageId: imageMessage, partIndex: 0 }])).resolves.toMatchObject({ refused: false });
        await expect(holdFor(threadId, OWNER, 1)).resolves.toMatchObject({ held: false });
        await expect(holdFor(threadId, OWNER, 9)).resolves.toMatchObject({ held: true });
    });

    it("refuses a caller whose grant to the chat is gone", async () => {
        await expect(holdFor(threadId, "someone-without-a-grant", 1)).resolves.toMatchObject({ held: false });
    });
});

describe("the thread query offers an image exactly where the resolver takes it", () => {
    interface Scenario {
        /** The file row; `"missing"` leaves the id pointing at a row that is gone. */
        file?: Record<string, unknown> | "missing";
        name: string;
        /** The part as stored, by the file's key. */
        part?: (key: string) => Record<string, unknown>;
        status?: string;
        takes: boolean;
        /** A text part before the image. */
        textFirst?: boolean;
    }

    const KEY = "agent-files/zzzz/00000000-0000-4000-8000-0000000000ff";
    const scenarios: Scenario[] = [
        { file: { nsfwStatus: "safe" }, name: "a finished row's cleared image", takes: true },
        { name: "a file the screening never judged", takes: true },
        { name: "an image after a text part", takes: true, textFirst: true },
        {
            name: "a part an older row stored as a signed URL",
            part: (key) => {
                return { data: `https://files.test/${key}?sig=abc`, mediaType: "image/png", type: "file" };
            },
            takes: true,
        },
        {
            name: "an image-typed part",
            part: (key) => {
                return { image: `storage:${key}`, mediaType: "image/png", type: "image" };
            },
            takes: true,
        },
        { name: "a row still pending", status: "pending", takes: false },
        { name: "a row that failed", status: "failed", takes: false },
        { file: "missing", name: "a file with no row", takes: false },
        { file: { discardingAt: 5 }, name: "a file being discarded", takes: false },
        { file: { mediaType: "application/pdf" }, name: "a file that is not an image", takes: false },
        { file: { nsfwStatus: "blocked" }, name: "a blocked image", takes: false },
        { file: { nsfwStatus: "pending" }, name: "a pending screening", takes: false },
        { file: { nsfwStatus: "checking" }, name: "a screening that is checking", takes: false },
        { file: { nsfwStatus: "failed" }, name: "a failed screening", takes: false },
        {
            name: "a part that is another object than its file",
            part: () => {
                return { data: `storage:${KEY_B}`, mediaType: "image/png", type: "file" };
            },
            takes: false,
        },
    ];

    it.each(scenarios)("agrees on $name", async ({ file, part, status, takes, textFirst }) => {
        const fileId = await insertFile(KEY, file === "missing" ? {} : { ...file });

        if (file === "missing") {
            await run(async (ctx) => await ctx.db.delete("chatFiles", fileId as never));
        }

        const stored: Record<string, unknown> = part ? part(KEY) : imagePart(KEY);
        const content = textFirst ? [{ text: "Here you go", type: "text" }, stored] : [stored];
        const messageId = await insertMessage(threadId, { content, fileIds: [fileId], status: status ?? "success" });
        const value = String(stored.data ?? stored.image);
        const shown = { type: "file", url: `https://files.test/${value.replace("storage:", "")}` } as { referenceId?: string; type: string; url: string };
        const files = await run(async (ctx) => await loadChatFiles({ db: ctx.db }, [fileId]));

        stampReferenceIds(
            [{ order: 1, parts: textFirst ? [{ text: "Here you go", type: "text" }, shown] : [shown], role: "assistant" }],
            [{ _id: messageId, fileIds: [fileId], message: { content, role: "assistant" }, order: 1, status: status ?? "success", stepOrder: 1 }],
            files,
        );

        const resolved = await keysFor([{ messageId, partIndex: 0 }]);

        expect(resolved.refused).toBe(!takes);
        expect(shown.referenceId !== undefined).toBe(takes);
        expect(shown.referenceId).toBe(takes ? `msg:${messageId}:0` : undefined);
    });
});
