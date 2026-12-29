/**
 * Knowledge search carries each chunk's file id through both legs and the RRF
 * fusion, next to the fields its callers already read (the chat tool, the
 * agent-run context and the public API's `searchKnowledge`, whose output
 * validator keeps its narrower shape). Eval runs match expected sources by it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb } from "../../test/db-cost";
import schema from "../schema";
import { getChunksByEmbeddingIds, keywordSearchChunks, recordKnowledgeSources, saveChunks } from "./functions";
import { readKnowledgeCitation, toKnowledgeSource } from "./citations";
import { fuseSearchLegs } from "./retrieve";

type Harness = ReturnType<typeof lunoraTest>;

const USER = "user-a";

let harness: Harness;
let fileId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    fileId = await harness.run(async (ctx: any) => {
        const id = await ctx.db.insert("knowledgeFiles", {
            chunkCount: 1,
            createdAt: 1,
            mimeType: "text/plain",
            name: "refunds.txt",
            size: 1,
            status: "indexed",
            userId: USER,
        });

        await ctx.db.insert("knowledgeChunks", {
            chunkIndex: 0,
            content: "Refunds are accepted within thirty days.",
            embeddingId: "emb-1",
            fileId: id,
            userId: USER,
        });

        return id;
    });
});

afterEach(() => {
    harness.close();
});

describe("knowledge search file ids", () => {
    it("returns the file id from the vector leg's chunk lookup", async () => {
        const rows = await harness.run(
            async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: ["emb-1"], knowledgeFileIds: [fileId], userId: USER }),
        );

        expect(rows).toMatchObject([{ fileId, fileName: "refunds.txt" }]);
    });

    it("reads more than 25 chunks and files in two shard statements, in embedding-id order", async () => {
        const seed = await harness.run(async (ctx: any) => {
            const files = [fileId];
            const embeddingIds = ["emb-1"];

            for (let index = 2; index <= 30; index += 1) {
                const id = await ctx.db.insert("knowledgeFiles", {
                    chunkCount: 1,
                    createdAt: 1,
                    mimeType: "text/plain",
                    name: `file-${String(index)}.txt`,
                    size: 1,
                    status: "indexed",
                    userId: USER,
                });

                files.push(id);
                embeddingIds.push(`emb-${String(index)}`);
                await ctx.db.insert("knowledgeChunks", {
                    chunkIndex: 0,
                    content: `content ${String(index)}`,
                    embeddingId: `emb-${String(index)}`,
                    fileId: id,
                    userId: USER,
                });
            }

            return { embeddingIds, files };
        });
        const requested = seed.embeddingIds.toReversed();
        const { cost, result } = await measureDb(
            async () =>
                await harness.run(
                    async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: requested, knowledgeFileIds: seed.files, userId: USER }),
                ),
        );

        expect(result).toHaveLength(30);
        expect(result.map((row: { embeddingId: string }) => row.embeddingId)).toStrictEqual(requested);
        expect(cost.byTable).toEqual({ knowledgeChunks: 1, knowledgeFiles: 1 });
        expect(cost.statements).toBe(2);
        expect(cost.global).toBe(0);
        expect(cost.rowsRead).toBe(60);
    });

    it("reads no rows for an empty id list, and stops at the first 100 embedding ids", async () => {
        const empty = await measureDb(
            async () =>
                await harness.run(
                    async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: [], knowledgeFileIds: [fileId], userId: USER }),
                ),
        );

        expect(empty.result).toStrictEqual([]);
        expect(empty.cost.statements).toBe(0);

        const embeddingIds = ["emb-1"];

        await harness.run(async (ctx: any) => {
            for (let index = 2; index <= 101; index += 1) {
                const embeddingId = `emb-${String(index)}`;

                embeddingIds.push(embeddingId);
                await ctx.db.insert("knowledgeChunks", { chunkIndex: index, content: `content ${String(index)}`, embeddingId, fileId, userId: USER });
            }
        });

        const requested = embeddingIds.toReversed();
        const rows = await harness.run(
            async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: requested, knowledgeFileIds: [fileId], userId: USER }),
        );

        expect(rows).toHaveLength(100);
        expect(rows.map((row: { embeddingId: string }) => row.embeddingId)).toStrictEqual(requested.slice(0, 100));
    });

    it("keeps duplicate input ids, picks the earliest chunk per embedding id, and skips foreign or missing files", async () => {
        const { foreignFileId, orphanId } = await harness.run(async (ctx: any) => {
            const insertFile = async (name: string, userId: string) =>
                await ctx.db.insert("knowledgeFiles", {
                    chunkCount: 1,
                    createdAt: 1,
                    mimeType: "text/plain",
                    name,
                    size: 1,
                    status: "indexed",
                    userId,
                });
            const foreignId = await insertFile("foreign.txt", "user-b");
            const goneId = await insertFile("gone.txt", USER);

            await ctx.db.insert("knowledgeChunks", {
                chunkIndex: 0,
                content: "Foreign file chunk.",
                embeddingId: "emb-foreign",
                fileId: foreignId,
                userId: USER,
            });
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 0, content: "Same id first.", embeddingId: "emb-dup", fileId, userId: USER });
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 0, content: "Same id later.", embeddingId: "emb-dup", fileId, userId: USER });
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 0, content: "Orphan chunk.", embeddingId: "emb-orphan", fileId: goneId, userId: USER });
            await ctx.db.delete("knowledgeFiles", goneId);

            return { foreignFileId: foreignId, orphanId: goneId };
        });

        const rows = await harness.run(
            async (ctx: any) =>
                await ctx.runQuery(getChunksByEmbeddingIds, {
                    embeddingIds: ["emb-dup", "emb-1", "emb-dup", "emb-foreign", "emb-orphan", "emb-missing"],
                    knowledgeFileIds: [fileId, foreignFileId, orphanId],
                    userId: USER,
                }),
        );

        expect(rows.map((row: { content: string; embeddingId: string }) => [row.embeddingId, row.content])).toStrictEqual([
            ["emb-dup", "Same id first."],
            ["emb-1", "Refunds are accepted within thirty days."],
            ["emb-dup", "Same id first."],
        ]);
        expect(rows[0].chunkId).toBe(rows[2].chunkId);
    });

    it("returns the vector leg's chunks in embedding-id order, and only the user's own", async () => {
        const { otherFileId } = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("knowledgeFiles", {
                chunkCount: 2,
                createdAt: 1,
                mimeType: "text/plain",
                name: "shipping.txt",
                size: 1,
                status: "indexed",
                userId: USER,
            });

            await ctx.db.insert("knowledgeChunks", { chunkIndex: 0, content: "Ships in two days.", embeddingId: "emb-2", fileId: id, userId: USER });
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 1, content: "Refunds take a week.", embeddingId: "emb-3", fileId, userId: USER });
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 2, content: "Someone else's.", embeddingId: "emb-x", fileId: id, userId: "user-b" });

            return { otherFileId: id };
        });

        const rows = await harness.run(
            async (ctx: any) =>
                await ctx.runQuery(getChunksByEmbeddingIds, {
                    embeddingIds: ["emb-3", "emb-x", "emb-2", "emb-1", "emb-missing"],
                    knowledgeFileIds: [fileId, otherFileId],
                    userId: USER,
                }),
        );

        expect(rows.map((row: { embeddingId: string; fileName: string }) => [row.embeddingId, row.fileName])).toStrictEqual([
            ["emb-3", "refunds.txt"],
            ["emb-2", "shipping.txt"],
            ["emb-1", "refunds.txt"],
        ]);
    });

    it("returns the file id from the keyword leg", async () => {
        const rows = await harness.run(
            async (ctx: any) => await ctx.runQuery(keywordSearchChunks, { knowledgeFileIds: [fileId], limit: 5, query: "refunds thirty days", userId: USER }),
        );

        expect(rows).toMatchObject([{ fileId, fileName: "refunds.txt" }]);
    });

    it("reads a chunk saved without a vector by keyword, and the vector lookup leaves it out", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 1, content: "Warranty claims need the receipt.", fileId, userId: USER });
        });

        const keyword = await harness.run(
            async (ctx: any) => await ctx.runQuery(keywordSearchChunks, { knowledgeFileIds: [fileId], limit: 5, query: "warranty receipt", userId: USER }),
        );
        const byVector = await harness.run(
            async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: ["emb-1"], knowledgeFileIds: [fileId], userId: USER }),
        );

        expect(keyword).toMatchObject([{ content: "Warranty claims need the receipt.", fileId }]);
        expect(byVector.map((row: { content: string }) => row.content)).toStrictEqual(["Refunds are accepted within thirty days."]);
    });

    it("finds a Cyrillic word with ё or й by the keyword leg, as the index stores it", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("knowledgeChunks", { chunkIndex: 1, content: "Ёж любит йод.", embeddingId: "emb-2", fileId, userId: USER });
        });

        for (const query of ["ёж", "йод"]) {
            const rows = await harness.run(
                async (ctx: any) => await ctx.runQuery(keywordSearchChunks, { knowledgeFileIds: [fileId], limit: 5, query, userId: USER }),
            );

            expect(rows, query).toMatchObject([{ content: "Ёж любит йод." }]);
        }
    });

    it("keeps the file id through fusion, alongside the existing fields, once per chunk", () => {
        const chunk = { chunkId: "c1", chunkIndex: 0, content: "Refunds…", fileId: "f1", fileName: "refunds.txt" };
        const other = { chunkId: "c2", chunkIndex: 3, content: "Shipping…", fileId: "f2", fileName: "shipping.txt" };
        const hits = fuseSearchLegs([chunk, other], [chunk]);

        expect(hits.map(({ score: _score, ...rest }) => rest)).toStrictEqual([
            { chunkId: "c1", chunkIndex: 0, content: "Refunds…", fileId: "f1", fileName: "refunds.txt" },
            { chunkId: "c2", chunkIndex: 3, content: "Shipping…", fileId: "f2", fileName: "shipping.txt" },
        ]);
    });
});

describe("knowledge search pages", () => {
    it("writes the page a chunk starts on into its metadata, and nothing for a chunk without one", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.runMutation(saveChunks, {
                chunks: [
                    { chunkIndex: 1, content: "Ibex grazing rules.", pageNumber: 4, sectionHeading: "Grazing" },
                    { chunkIndex: 2, content: "No page here.", pageNumber: undefined },
                ],
                fileId,
                userId: USER,
            });
        });

        const rows = await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("knowledgeChunks")
                    .withIndex("by_fileId_chunkIndex", (q: any) => q.eq("fileId", fileId))
                    .collect(),
        );
        const byIndex = new Map<number, { metadata?: object }>(rows.map((row: any) => [row.chunkIndex, row]));

        expect(byIndex.get(1)?.metadata).toStrictEqual({ pageNumber: 4, sectionHeading: "Grazing" });
        expect(byIndex.get(2)?.metadata).toBeUndefined();
    });

    it("returns the page from both legs, and leaves it out for a chunk that has none", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.runMutation(saveChunks, {
                chunks: [{ chunkIndex: 1, content: "Ibex grazing rules.", pageNumber: 4 }],
                fileId,
                userId: USER,
            });
        });

        const vector = await harness.run(
            async (ctx: any) => await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: ["emb-1"], knowledgeFileIds: [fileId], userId: USER }),
        );
        const keyword = await harness.run(
            async (ctx: any) => await ctx.runQuery(keywordSearchChunks, { knowledgeFileIds: [fileId], limit: 5, query: "ibex", userId: USER }),
        );

        expect(vector[0]).not.toHaveProperty("pageNumber");
        expect(keyword).toMatchObject([{ content: "Ibex grazing rules.", pageNumber: 4 }]);
    });

    it("keeps the page on a recorded citation through the message row", async () => {
        const messageId = await harness.run(
            async (ctx: any) => await ctx.db.insert("messages", { order: 0, status: "complete", stepOrder: 0, threadId: "thread-1", tool: false }),
        );

        await harness.run(async (ctx: any) => {
            await ctx.runMutation(recordKnowledgeSources, {
                messageId,
                sources: [
                    toKnowledgeSource(
                        { chunkId: "c9", chunkIndex: 3, content: "Ibex grazing rules.", fileId, fileName: "herd.pdf", pageNumber: 7, score: 1 },
                        1,
                    ),
                ],
            });
        });

        const row = await harness.run(async (ctx: any) => await ctx.db.get("messages", messageId));

        expect(readKnowledgeCitation(row.sources[0].providerMetadata)).toMatchObject({ chunkId: "c9", pageNumber: 7 });
    });
});

describe("a file added from a sign-in not the owner's own", () => {
    const addFlagged = async (status: string): Promise<string> =>
        await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("knowledgeFiles", {
                addedByOthersAt: 1,
                chunkCount: 1,
                createdAt: 1,
                mimeType: "text/plain",
                name: `theirs-${status}.txt`,
                size: 1,
                status,
                userId: USER,
            });

            await ctx.db.insert("knowledgeChunks", {
                chunkIndex: 0,
                content: `Refunds take ninety days (${status}).`,
                embeddingId: `emb-${status}`,
                fileId: id,
                userId: USER,
            });

            return id;
        });
    const flagOf = (rows: { addedByOthers?: true; fileId: string }[]) => Object.fromEntries(rows.map((row) => [row.fileId, row.addedByOthers ?? false]));

    it("says so on each leg's chunk of it, indexed or named outright, and not on the owner's own file", async () => {
        const indexed = await addFlagged("indexed");
        const pending = await addFlagged("pending");
        const fileIds = [fileId, indexed, pending];
        const keyword = await harness.run(
            async (ctx: any) => await ctx.runQuery(keywordSearchChunks, { knowledgeFileIds: fileIds, limit: 10, query: "refunds", userId: USER }),
        );
        const byVector = await harness.run(
            async (ctx: any) =>
                await ctx.runQuery(getChunksByEmbeddingIds, { embeddingIds: ["emb-1", "emb-indexed", "emb-pending"], knowledgeFileIds: fileIds, userId: USER }),
        );
        const expected = { [fileId]: false, [indexed]: true, [pending]: true };

        expect(flagOf(keyword)).toStrictEqual(expected);
        expect(flagOf(byVector)).toStrictEqual(expected);
    });

    it("keeps the flag through fusion", () => {
        const theirs = { addedByOthers: true as const, chunkId: "c1", chunkIndex: 0, content: "Refunds…", fileId: "f1", fileName: "theirs.txt" };
        const mine = { chunkId: "c2", chunkIndex: 0, content: "Shipping…", fileId: "f2", fileName: "mine.txt" };

        expect(fuseSearchLegs([theirs], [mine]).map((hit) => hit.addedByOthers)).toStrictEqual([true, undefined]);
    });
});
