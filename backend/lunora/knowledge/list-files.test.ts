/**
 * What `listFiles` hands the client: a file with no document job as its row is stored, every column of it, and a document job's file
 * without what the job keeps for itself.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { signedIn } from "../../test/signed-in";
import schema from "../schema";
import { listFiles } from "./functions";
import { listedKnowledgeFileFields } from "./schema";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let USER: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

const insert = async (row: Record<string, unknown>): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", { createdAt: 1, mimeType: "text/plain", name: "x", size: 1, status: "indexed", userId: USER, ...row }),
    )) as string;

const stored = async (fileId: string): Promise<Record<string, unknown>> => await harness.run(async (ctx: any) => await ctx.db.get("knowledgeFiles", fileId));

const listed = async (): Promise<Record<string, unknown>[]> => {
    const files = (await signedIn(harness, USER).query(listFiles as never, {} as never)) as Record<string, unknown>[];

    return files.toSorted((a, b) => String(a.name).localeCompare(String(b.name)));
};

describe("listFiles", () => {
    it("returns a file with no job exactly as its row is stored, and none being removed", async () => {
        const collectionId = await harness.run(
            async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: USER }),
        );
        const vaultFileId = await harness.run(
            async (ctx: any) => await ctx.db.insert("files", { key: "vault/notes", name: "notes.txt", size: 1, type: "text/plain", userId: USER }),
        );
        const full = await insert({
            addedByOthersAt: 2,
            chunkCount: 3,
            collectionId,
            error: "",
            ingestDigest: "digest",
            name: "a",
            organizationId: "org",
            relativePath: "docs/a.txt",
            sourceUrl: "https://example.com/a",
            storageKey: "knowledge/a",
            summary: "A summary.",
            updatedAt: 4,
            vaultFileId,
        });
        const bare = await insert({ name: "b" });

        await insert({ name: "c", status: "deleting" });

        await expect(listed()).resolves.toStrictEqual([await stored(full), await stored(bare)]);
    });

    it("keeps a document job's own fields on the server, and shows its progress", async () => {
        const progress = { chunksDone: 128, pagesDone: 400, pagesTotal: 400, phase: "indexing" };
        const fileId = await insert({
            ingestCursor: { chunkCount: 128, chunkInSlice: 128, slice: 0, sliceCount: 2, tablesBefore: 0 },
            ingestFileRef: `knowledge:${USER}:row`,
            ingestJobId: "job-1",
            ingestPinned: { headings: true, pages: true, parserVersion: 2 },
            ingestProgress: progress,
            status: "processing",
        });
        const kept = new Set(["ingestCursor", "ingestFileRef", "ingestJobId", "ingestPinned"]);
        const shown = Object.fromEntries(Object.entries(await stored(fileId)).filter(([column]) => !kept.has(column)));

        await expect(listed()).resolves.toStrictEqual([shown]);
        expect(shown.ingestProgress).toStrictEqual(progress);
    });

    it("names every column of the table, as shown or as kept back", () => {
        const columns = Object.keys((schema.tables as Record<string, { shape: object }>).knowledgeFiles!.shape);
        const named = [...Object.keys(listedKnowledgeFileFields), "ingestCursor", "ingestFileRef", "ingestJobId", "ingestPinned"];

        const byName = (a: string, b: string): number => a.localeCompare(b);

        expect(named.toSorted(byName)).toStrictEqual([...columns, "_creationTime", "_id"].toSorted(byName));
    });
});
