import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";
import { internal } from "../../_generated/internal";
import { changeMessageFiles } from "../../agent/files";
import { READ_DOCUMENT_MAX_CHARS, extractedTextKeyFor } from "../../lib/extracted-text";
import schema from "../../schema";
import { readDocumentTool } from "./read-document";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const OWNER = "user-owner";
const STRANGER = "user-stranger";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let objects: Map<string, Uint8Array>;
let threadId: string;
let otherThreadId: string;
let fileId: string;

/** An in-memory bucket: `download` honours a range as R2 does (clamped to the object) and streams in small chunks, so a multi-byte character can straddle two chunks. */
const storage = () => {
    return {
        download: vi.fn(async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const all = objects.get(key);

            if (!all) {
                return null;
            }

            const range = options?.range;
            const bytes = range ? all.subarray(range.offset, range.offset + range.length) : all;
            let at = 0;

            return {
                body: new ReadableStream<Uint8Array>({
                    pull(controller) {
                        if (at >= bytes.byteLength) {
                            controller.close();

                            return;
                        }

                        controller.enqueue(bytes.slice(at, at + 5));
                        at += 5;
                    },
                }),
                size: all.byteLength,
            };
        }),
    };
};

let bucket: ReturnType<typeof storage>;

const makeTool = (userId: string, onThread?: string) => {
    const ctx = {
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (c: any) => await c.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (c: any) => await c.runQuery(reference, args)),
        storage: bucket,
    };
    const tool = { ...readDocumentTool(ctx as never, { threadId: onThread ?? threadId, userId }), ctx } as unknown as {
        execute: (input: { fileId: string; from: number; to: number }, options: unknown) => Promise<any>;
    };

    return async (input: { fileId?: string; from: number; to: number }) => await tool.execute({ fileId, ...input }, { messages: [], toolCallId: "call-1" });
};

const insertFile = async (columns: Record<string, unknown>, userId = OWNER) =>
    (await harness.run(async (ctx: any) => {
        const id = await ctx.db.insert("chatFiles", {
            extractionStatus: "completed",
            filename: "report.pdf",
            hash: `hash-${Math.random()}`,
            lastTouchedAt: 1,
            mediaType: "application/pdf",
            refcount: 1,
            storageId: `storage-${Math.random()}`,
            ...columns,
        });

        await ctx.db.insert("chatFileAccess", { createdAt: 1, fileId: id, userId });

        return id;
    })) as string;

const attach = async (onThread: string, id: string) =>
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("messages", {
            fileIds: [id],
            message: { content: "attached", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "attached",
            threadId: onThread,
            tool: false,
            userId: OWNER,
        });
        await changeMessageFiles(ctx, onThread as never, [], [id as never]);
    });

const thread = async () =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "Chat", updatedAt: 3, userId: OWNER }),
    )) as string;

/** A file whose whole text is in R2 and whose row keeps `preview`. */
const storedFile = async (text: string, preview = text.slice(0, 10)) => {
    const id = await insertFile({ extractedChars: text.length, extractedText: preview });

    objects.set(extractedTextKeyFor(id), new TextEncoder().encode(text));
    await harness.run(async (ctx: any) => await ctx.db.patch("chatFiles", id, { extractedTextKey: extractedTextKeyFor(id) }));

    return id;
};

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("../../agent/files"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    objects = new Map();
    bucket = storage();
    threadId = await thread();
    otherThreadId = await thread();
});

afterEach(() => {
    harness.close();
});

describe("readDocument", () => {
    it("reads the requested range of an ASCII text from R2, and says whether more follows", async () => {
        const text = "abcdefghij".repeat(100);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const read = makeTool(OWNER);

        await expect(read({ from: 10, to: 25 })).resolves.toMatchObject({ fileId, from: 10, more: true, text: text.slice(10, 25), to: 25, total: 1000 });
        await expect(read({ from: 990, to: 1200 })).resolves.toMatchObject({ fileId, from: 990, more: false, text: text.slice(990), to: 1000, total: 1000 });
        // A range the text never reaches is empty, not an error.
        await expect(read({ from: 1000, to: 1100 })).resolves.toMatchObject({ more: false, text: "", total: 1000 });
    });

    it("counts characters, not bytes, in a multi-byte text, across chunk boundaries", async () => {
        // Two-, three- and four-byte characters (the last is a surrogate pair: two units): offsets are UTF-16 units, as `extractedChars` counts.
        const text = "héllo wörld — 日本語のテキスト 😀 ".repeat(40);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const read = makeTool(OWNER);

        for (const [from, to] of [
            [0, 30],
            [13, 14],
            [100, 333],
            [400, 600],
        ] as const) {
            const result = await read({ from, to });
            // A cut inside a surrogate pair drops the half character, so the range may be a unit short at either end.
            const lo = result.from;

            expect(result.text).toBe(text.slice(lo, result.to));
            expect(result.to - result.from).toBeGreaterThanOrEqual(to - from - 2);
        }

        const head = await read({ from: 0, to: 20 });

        expect(head.text).toBe(text.slice(0, 20));
        // A request starting inside a pair does not return half of it.
        const emoji = text.indexOf("😀");

        const inside = await read({ from: emoji + 1, to: emoji + 6 });

        expect(inside.text).toBe(text.slice(emoji + 2, emoji + 6));
    });

    it("reads only the first part of the object it needs (a ranged read), never the whole", async () => {
        const text = "x".repeat(50_000);

        fileId = await storedFile(text);
        await attach(threadId, fileId);
        await makeTool(OWNER)({ from: 0, to: 100 });

        expect(bucket.download).toHaveBeenCalledWith(extractedTextKeyFor(fileId), { range: { length: 303, offset: 0 } });
    });

    it("caps one call at 50k characters", async () => {
        const text = "y".repeat(120_000);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const result = await makeTool(OWNER)({ from: 1000, to: 120_000 });

        expect(READ_DOCUMENT_MAX_CHARS).toBe(50_000);
        expect(result.text).toHaveLength(50_000);
        expect(result).toMatchObject({ from: 1000, more: true, to: 51_000, total: 120_000 });
    });

    it("reads a text held in the row when there is no object", async () => {
        fileId = await insertFile({ extractedChars: 11, extractedText: "hello world" });
        await attach(threadId, fileId);

        await expect(makeTool(OWNER)({ from: 6, to: 11 })).resolves.toMatchObject({ more: false, text: "world", to: 11, total: 11 });
        expect(bucket.download).not.toHaveBeenCalled();
    });

    it("refuses a file that is not on this thread, even the caller's own", async () => {
        fileId = await insertFile({ extractedChars: 5, extractedText: "hello" });
        await attach(otherThreadId, fileId);

        await expect(makeTool(OWNER)({ from: 0, to: 5 })).resolves.toMatchObject({ found: false });
    });

    it("refuses a file the caller has no grant for and no read access to the thread of", async () => {
        fileId = await insertFile({ extractedChars: 5, extractedText: "hello" }, OWNER);
        await attach(threadId, fileId);

        await expect(makeTool(STRANGER)({ from: 0, to: 5 })).resolves.toMatchObject({ found: false });
        // Its positive twin.
        await expect(makeTool(OWNER)({ from: 0, to: 5 })).resolves.toMatchObject({ fileId, text: "hello" });
    });

    it("refuses an id that is no file, and a file with no text", async () => {
        const empty = await insertFile({ extractionStatus: "failed" });

        await attach(threadId, empty);

        await expect(makeTool(OWNER)({ fileId: empty, from: 0, to: 5 })).resolves.toMatchObject({ found: false });
        await expect(makeTool(OWNER)({ fileId: "not-an-id", from: 0, to: 5 })).resolves.toMatchObject({ found: false });
    });

    it("is offered only for a chat that holds a document with text", async () => {
        const probe = async (id: string) =>
            await harness.run(async (ctx: any) => await ctx.runQuery(internal.agent.files.threadHasDocumentText, { threadId: id }));

        await expect(probe(threadId)).resolves.toBe(false);

        const noText = await insertFile({ extractionStatus: "failed" });

        await attach(threadId, noText);
        await expect(probe(threadId)).resolves.toBe(false);

        fileId = await insertFile({ extractedChars: 5, extractedText: "hello" });
        await attach(threadId, fileId);
        await expect(probe(threadId)).resolves.toBe(true);
        await expect(probe(otherThreadId)).resolves.toBe(false);
    });

    it("reads on from where it stopped when `from` is the last answer's `to`: paging costs the document once, not the sum of the prefixes", async () => {
        const text = "héllo wörld — 日本語 😀 ".repeat(200);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const read = makeTool(OWNER);
        const first = await read({ from: 0, to: 300 });

        // Nothing the model could copy or forge is in the answer.
        expect(Object.keys(first)).not.toContain("cursor");
        bucket.download.mockClear();

        const second = await read({ from: first.to, to: first.to + 300 });

        expect(second.text).toBe(text.slice(first.to, second.to));
        expect(second.from).toBe(first.to);
        // A ranged read that starts at the stored byte, not at 0.
        const [, options] = bucket.download.mock.calls[0]!;

        expect(options!.range!.offset).toBeGreaterThan(300);

        // Paging to the end reproduces the whole text with no gap and no overlap.
        let pages = first.text + second.text;
        let page = second;

        while (page.more) {
            page = await read({ from: page.to, to: page.to + 700 });
            pages += page.text;
        }

        expect(pages).toBe(text);
    });

    it("reads from the start for an offset it never handed out, and a cursor-like string planted in the text has no effect", async () => {
        const text = "0123456789".repeat(20);

        fileId = await storedFile(`${text} ${fileId}.20.40 `.repeat(1));
        await attach(threadId, fileId);

        const read = makeTool(OWNER);

        // `from` 20 was never an end this tool returned: the bytes before it are counted from the start, whatever the text says.
        await expect(read({ from: 20, to: 40 })).resolves.toMatchObject({ from: 20, text: text.slice(20, 40), to: 40 });
        expect(bucket.download.mock.calls.at(-1)![1]!.range!.offset).toBe(0);
        // A field the model might copy is not part of the input.
        await expect(read({ cursor: `${fileId}.20.40`, from: 20, to: 40 } as never)).resolves.toMatchObject({ from: 20, text: text.slice(20, 40) });
        expect(bucket.download.mock.calls.at(-1)![1]!.range!.offset).toBe(0);
    });

    it("says where a range really started when it began inside a surrogate pair, and moves forward", async () => {
        const text = "ab😀cd".repeat(10);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const result = await makeTool(OWNER)({ from: 3, to: 4 });

        // Unit 3 is the low half of the pair: the range starts after it, and still returns a character's worth.
        expect(result).toMatchObject({ from: 4, text: "c", to: 5 });
        expect(result.to).toBeGreaterThan(3);
    });

    it("never answers with nothing read and text left: an unreadable object past the row's preview is an error, not a loop", async () => {
        fileId = await storedFile("z".repeat(1000), "z".repeat(10));
        await attach(threadId, fileId);
        objects.delete(extractedTextKeyFor(fileId));
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        const read = makeTool(OWNER);

        await expect(read({ from: 100, to: 200 })).resolves.toMatchObject({ found: false });
        // What the preview holds is still answered.
        await expect(read({ from: 0, to: 5 })).resolves.toMatchObject({ text: "zzzzz" });
    });

    it("stops a run that has read all it may, and clips the call that crosses the cap", async () => {
        const text = "q".repeat(450_000);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const read = makeTool(OWNER);
        let got = 0;

        for (let from = 0; from < 400_000; from += 50_000) {
            const page = await read({ from, to: from + 50_000 });

            got += page.text.length;
        }

        expect(got).toBe(400_000);
        await expect(read({ from: 400_000, to: 450_000 })).resolves.toMatchObject({ found: false, reason: expect.stringContaining("read all") });
    });

    it("holds the run's cap across calls that run at once: each reserves before it reads", async () => {
        const text = "p".repeat(500_000);

        fileId = await storedFile(text);
        await attach(threadId, fileId);

        const read = makeTool(OWNER);
        const answers = await Promise.all(Array.from({ length: 20 }, async (_, index) => await read({ from: index * 20_000, to: index * 20_000 + 50_000 })));
        const got = answers.reduce((sum, answer) => sum + (answer.text?.length ?? 0), 0);

        expect(got).toBeLessThanOrEqual(400_000);
        expect(answers.some((answer) => answer.found === false)).toBe(true);

        // What a refused or failed call reserved is given back, so later calls still read what is left.
        const rest = await read({ from: 0, to: 10 });

        expect(rest.text === undefined || rest.text.length <= 10).toBe(true);
    });

    it("refuses a file of a locked chat: a run holds no unlock proof, and the chat does not offer the tool", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { lockedAt: 2 });
            await ctx.db.insert("threadPasscodes", {
                createdAt: 1,
                epoch: "e",
                failedAttempts: 0,
                hash: "h",
                iterations: 1000,
                salt: "s",
                threadId,
                updatedAt: 1,
                userId: OWNER,
            });
        });
        fileId = await insertFile({ extractedChars: 5, extractedText: "hello" });
        await attach(threadId, fileId);

        await expect(makeTool(OWNER)({ from: 0, to: 5 })).resolves.toMatchObject({ found: false });
        await expect(harness.run(async (ctx: any) => await ctx.runQuery(internal.agent.files.threadHasDocumentText, { threadId }))).resolves.toBe(false);
    });

    it("lets a collaborator with read access to the chat read a file the owner attached (no grant of their own)", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: "user-collab" });
        });
        fileId = await insertFile({ extractedChars: 5, extractedText: "hello" });
        await attach(threadId, fileId);

        await expect(makeTool("user-collab")({ from: 0, to: 5 })).resolves.toMatchObject({ fileId, text: "hello" });
    });

    it("lets a failed lookup surface instead of answering it as a missing file", async () => {
        const failing = {
            runQuery: async () => {
                throw new Error("database unavailable");
            },
            storage: bucket,
        };
        const tool = readDocumentTool(failing as never, { threadId, userId: OWNER }) as unknown as {
            execute: (input: unknown, options: unknown) => Promise<unknown>;
        };

        await expect((tool as any).execute.call({ ctx: failing }, { fileId: "x", from: 0, to: 5 }, { messages: [], toolCallId: "c" })).rejects.toThrow(
            "database unavailable",
        );
    });
});
