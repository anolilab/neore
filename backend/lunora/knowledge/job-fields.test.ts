/**
 * A document job's file as the queries that return whole rows hand it to a client: its progress, that it is a job's (`documentJob`), and
 * none of what the job keeps for itself.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { signedIn } from "../../test/signed-in";
import schema from "../schema";
import { getProjectKnowledge } from "./agent-assignment";
import { getThreadKnowledge, listFiles } from "./functions";
import { listedKnowledgeFileFields } from "./schema";

type Harness = ReturnType<typeof lunoraTest>;

const PROGRESS = { chunksDone: 128, pagesDone: 400, pagesTotal: 400, phase: "indexing" };
const KEPT = new Set(["ingestCursor", "ingestFileRef", "ingestJobId", "ingestPinned"]);
/** What a client is told that is no column of the row. */
const DERIVED = new Set(["documentJob"]);

let harness: Harness;
let USER: string;
let fileId: string;

const insert = async (table: string, row: Record<string, unknown>): Promise<string> =>
    (await harness.run(async (ctx: any) => await ctx.db.insert(table, row))) as string;

/** The stored row without what the job keeps for itself, and with what it is said to be. */
const shown = async (): Promise<Record<string, unknown>> => {
    const row = (await harness.run(async (ctx: any) => await ctx.db.get("knowledgeFiles", fileId))) as Record<string, unknown>;

    return { ...Object.fromEntries(Object.entries(row).filter(([column]) => !KEPT.has(column))), documentJob: true };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    USER = await insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 });
    fileId = await insert("knowledgeFiles", {
        createdAt: 1,
        ingestCursor: { chunkCount: 128, chunkInSlice: 128, slice: 0, sliceCount: 2, tablesBefore: 0 },
        ingestFileRef: `knowledge:${USER}:row`,
        ingestJobId: "job-1",
        ingestPinned: { headings: true, pages: true, parserVersion: 2 },
        ingestProgress: PROGRESS,
        mimeType: "application/pdf",
        name: "big.pdf",
        size: 1,
        status: "processing",
        userId: USER,
    });
});

afterEach(() => {
    harness.close();
});

describe("a document job's file", () => {
    it("is listed with its progress and without the job's fields", async () => {
        const row = await shown();

        await expect(signedIn(harness, USER).query(listFiles as never, {} as never)).resolves.toStrictEqual([row]);
        expect(row.ingestProgress).toStrictEqual(PROGRESS);
    });

    it("is listed as stopped once it is", async () => {
        await harness.run(
            async (ctx: any) => await ctx.db.patch("knowledgeFiles", fileId, { ingestProgress: { ...PROGRESS, stopped: true }, status: "failed" }),
        );

        await expect(signedIn(harness, USER).query(listFiles as never, {} as never)).resolves.toMatchObject([
            { documentJob: true, ingestProgress: { stopped: true }, status: "failed" },
        ]);
    });

    it("is attached to a chat without the job's fields", async () => {
        const threadId = await insert("threads", { status: "active", userId: USER });

        await insert("threadKnowledge", { addedAt: 5, knowledgeFileId: fileId, threadId });

        await expect(signedIn(harness, USER).query(getThreadKnowledge as never, { threadId } as never)).resolves.toStrictEqual([
            { ...(await shown()), addedAt: 5 },
        ]);
    });

    it("is listed in a project without the job's fields", async () => {
        const projectId = await insert("projects", { createdAt: 1, title: "Work", updatedAt: 1, userId: USER });

        await insert("projectKnowledge", { assignedAt: 6, knowledgeFileId: fileId, projectId });

        await expect(signedIn(harness, USER).query(getProjectKnowledge as never, { projectId } as never)).resolves.toStrictEqual([
            { ...(await shown()), assignedAt: 6 },
        ]);
    });
});

describe("listFiles' declared output", () => {
    it("names every column of the table, as shown or as kept back", () => {
        const byName = (a: string, b: string): number => a.localeCompare(b);
        const columns = Object.keys((schema.tables as Record<string, { shape: object }>).knowledgeFiles!.shape);

        expect([...Object.keys(listedKnowledgeFileFields), ...KEPT].toSorted(byName)).toStrictEqual(
            [...columns, ...DERIVED, "_creationTime", "_id"].toSorted(byName),
        );
    });
});
