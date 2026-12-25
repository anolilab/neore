/**
 * A deleted chat takes along what was made in it: its canvas documents and their versions, its slide decks and slides, and the variable
 * values typed into its prompts. They hold the person's own text, so one left behind outlives the chat its owner deleted.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { _deletePageForThreadId } from "./threads";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

/** A chat with one of each kind of work product, so a count of 1 per table says nothing was missed. */
const seed = async (title: string) =>
    await harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title, userId: "u1" });
        const documentId = await ctx.db.insert("documents", { content: "canvas text", kind: "text", threadId, title, userId: "u1", version: 2 });

        await ctx.db.insert("documentVersions", { content: "an earlier text", createdAt: 1, documentId, userId: "u1", version: 1 });

        const presentationId = await ctx.db.insert("presentations", { createdAt: 1, name: title, threadId, title, updatedAt: 1, userId: "u1" });

        await ctx.db.insert("presentationSlides", { createdAt: 1, htmlContent: "<p>slide</p>", presentationId, slideNumber: 1, title, updatedAt: 1 });
        await ctx.db.insert("threadVariables", { threadId, updatedAt: 1, userId: "u1", variables: [{ name: "client", value: "typed by the person" }] });

        return threadId as string;
    });

const TABLES = ["documents", "documentVersions", "presentations", "presentationSlides", "threadVariables"] as const;

const counts = async (): Promise<Record<string, number>> =>
    await harness.run(async (ctx: any) => {
        const result: Record<string, number> = {};

        for (const table of TABLES) {
            const rows = await ctx.db.query(table).collect();

            result[table] = rows.length;
        }

        return result;
    });

/** The page the chat's deletion runs again until it reports done. */
const deleteThread = async (threadId: string): Promise<void> => {
    let cursor: string | null | undefined;

    for (let round = 0; round < 20; round += 1) {
        const page = await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { cursor: cursor ?? undefined, threadId }));

        if (page.isDone) {
            return;
        }

        cursor = page.cursor;
    }

    throw new Error("the chat's deletion did not finish in 20 pages");
};

describe("deleting a chat", () => {
    it("deletes its documents, versions, slide decks, slides and variable values", async () => {
        const doomed = await seed("doomed");

        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({ documents: 0, documentVersions: 0, presentations: 0, presentationSlides: 0, threadVariables: 0 });
    });

    it("leaves another chat's work alone", async () => {
        const doomed = await seed("doomed");

        await seed("kept");
        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({ documents: 1, documentVersions: 1, presentations: 1, presentationSlides: 1, threadVariables: 1 });
    });
});
