import { describe, expect, it } from "vitest";

import type { Id } from "../../_generated/dataModel";
import { MAX_HOST_REPLY_CHARS } from "./constants";
import { MAX_TAIL_PAGES, MAX_TRANSCRIPT_PAGES, OMITTED_MARKER, readHostTranscript } from "./finish";

type Chunk = { event?: unknown; reasoning?: string; seq: number; text: string };

/** A chunk table that pages like the real one: ordered by seq, `limit` rows a page, a cursor that is the next offset. */
const chunkTable = (chunks: Chunk[]) => {
    const reads: string[] = [];
    const db = {
        persistentChunks: {
            findMany: async ({ cursor, limit, orderBy }: { cursor?: string; limit: number; orderBy: [{ seq: "asc" | "desc" }] }) => {
                const direction = orderBy[0].seq;

                reads.push(direction);

                const ordered = direction === "asc" ? chunks : chunks.toReversed();
                const start = cursor === undefined ? 0 : Number(cursor);
                const end = start + limit;

                return { continueCursor: String(end), isDone: end >= ordered.length, page: ordered.slice(start, end) };
            },
        },
    };

    return { ctx: { db } as unknown as Parameters<typeof readHostTranscript>[0], reads };
};

const textOf = async (ctx: Parameters<typeof readHostTranscript>[0]) => {
    const { text } = await read(ctx);

    return text;
};

const read = (ctx: Parameters<typeof readHostTranscript>[0]) => readHostTranscript(ctx, "stream" as Id<"persistentStreams">);

/** `count` chunks of tool events (no text), then whatever follows. */
const events = (count: number, from = 0): Chunk[] =>
    Array.from({ length: count }, (_, index) => {
        return { seq: from + index, text: "" };
    });

describe("readHostTranscript", () => {
    it("reads a short turn whole, in order, without going back for a tail", async () => {
        const { ctx, reads } = chunkTable([
            { seq: 0, text: "Hello" },
            { seq: 1, text: "" },
            { seq: 2, text: " there" },
        ]);

        expect(await textOf(ctx)).toBe("Hello there");
        expect(new Set(reads)).toEqual(new Set(["asc"]));
    });

    it("keeps nothing of the agent's plan or its tool rows on the saved reply", async () => {
        const { ctx } = chunkTable([
            { event: { entries: [{ content: "Read the code", priority: "high", status: "completed" }], kind: "plan" }, seq: 0, text: "" },
            { event: { id: "t1", kind: "tool", status: "completed", title: "Run tests", toolKind: "execute" }, seq: 1, text: "" },
            { seq: 2, text: "Done." },
        ]);

        // The calls are read for the reply's check line alone (`reply-check.ts`); the reply itself is the words.
        const { tallies, ...kept } = await read(ctx);

        expect(kept).toEqual({ children: [], media: [], reasoning: "", text: "Done." });
        expect(tallies?.calls.size).toBe(1);
    });

    it("knows no calls of a turn it did not read whole", async () => {
        const call = { event: { id: "t1", kind: "tool", status: "completed", title: "pnpm test", toolKind: "execute" }, seq: 0, text: "" };
        const { ctx } = chunkTable([call, ...events(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES + 1), 1)]);

        const { tallies } = await read(ctx);

        expect(tallies).toBeUndefined();
    });

    it("knows no calls once the text is full with events still unread", async () => {
        const call = { event: { id: "t1", kind: "tool", status: "completed", title: "pnpm test", toolKind: "execute" }, seq: 0, text: "" };
        const words = { seq: 1, text: "x".repeat(MAX_HOST_REPLY_CHARS) };
        const { ctx } = chunkTable([call, words, ...events(200 * (MAX_TRANSCRIPT_PAGES + 1), 2)]);

        const { tallies, text } = await read(ctx);

        expect(text).toHaveLength(MAX_HOST_REPLY_CHARS);
        expect(tallies).toBeUndefined();
    });

    it("stops the front read at its page budget when the text never fills", async () => {
        const { ctx, reads } = chunkTable(
            events(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES + 1)).map((chunk) => {
                return { ...chunk, reasoning: "thinking " };
            }),
        );

        const transcript = await read(ctx);

        expect(reads.filter((direction) => direction === "asc")).toHaveLength(MAX_TRANSCRIPT_PAGES);
        expect(reads.filter((direction) => direction === "desc")).toHaveLength(MAX_TAIL_PAGES);
        // The front pages and the tail pages are what was read, not the whole history.
        expect(transcript.reasoning).toBe("thinking ".repeat(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES)));
    });

    it("keeps the final reply of a turn with more tool events than the front budget reads", async () => {
        const chunks = [{ seq: 0, text: "Looking. " }, ...events(200 * MAX_TRANSCRIPT_PAGES + 50, 1)];

        chunks.push({ seq: chunks.length, text: "All" }, { seq: chunks.length + 1, text: " done." });

        const { ctx } = chunkTable(chunks);

        expect(await textOf(ctx)).toBe("Looking. All done.");
    });

    it("marks what it left out when the front and the tail do not meet", async () => {
        const chunks = [{ seq: 0, text: "Looking. " }, ...events(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES) + 50, 1)];

        chunks.push({ seq: chunks.length, text: "All" }, { seq: chunks.length + 1, text: " done." });

        const { ctx } = chunkTable(chunks);

        expect(await textOf(ctx)).toBe(`Looking. ${OMITTED_MARKER}All done.`);
    });

    it("marks what it left out even when the front held only tool events", async () => {
        const chunks = [
            ...events(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES) + 50),
            { seq: 200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES) + 50, text: "All done." },
        ];
        const { ctx } = chunkTable(chunks);

        expect(await textOf(ctx)).toBe(`${OMITTED_MARKER}All done.`);
    });

    it("adds no marker when the tail has no text to separate from the front", async () => {
        const chunks = [{ seq: 0, text: "Looking. " }, ...events(200 * (MAX_TRANSCRIPT_PAGES + MAX_TAIL_PAGES) + 50, 1)];
        const { ctx } = chunkTable(chunks);

        expect(await textOf(ctx)).toBe("Looking. ");
    });

    it("joins the tail on without a marker when it starts where the front read stopped", async () => {
        const chunks = [...events(200 * MAX_TRANSCRIPT_PAGES), { seq: 200 * MAX_TRANSCRIPT_PAGES, text: "Done." }];
        const { ctx } = chunkTable(chunks);

        expect(await textOf(ctx)).toBe("Done.");
    });

    it("keeps collecting a child's events after the parent's text has reached its cap", async () => {
        const chunks: Chunk[] = [
            { seq: 0, text: "x".repeat(MAX_HOST_REPLY_CHARS) },
            ...events(250, 1),
            { event: { field: "text", kind: "child_text", spawnId: "task1", text: "late child words" }, seq: 251, text: "" },
            { event: { kind: "child_end", spawnId: "task1", status: "completed" }, seq: 252, text: "" },
        ];
        const { ctx } = chunkTable(chunks);
        const transcript = await read(ctx);

        expect(transcript.text).toHaveLength(MAX_HOST_REPLY_CHARS);
        expect(transcript.children).toMatchObject([{ spawnId: "task1", status: "completed", text: "late child words" }]);
    });
});
