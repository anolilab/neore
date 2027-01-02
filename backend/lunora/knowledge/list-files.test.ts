/**
 * What `listFiles` hands the client for a file with no document job: its row as stored, every column of it. It names nothing a document
 * job adds, so it runs as it is without one. The job's files are in `job-fields.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { signedIn } from "../../test/signed-in";
import schema from "../schema";
import { listFiles } from "./functions";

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
});
