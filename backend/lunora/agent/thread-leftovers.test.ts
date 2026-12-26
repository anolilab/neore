/**
 * A deleted chat takes along what was made in it: its canvas documents and their versions, its slide decks and slides, the variable
 * values typed into its prompts and the replies suggested from its text. They hold the person's own text, so one left behind outlives the chat its owner deleted.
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
        await ctx.db.insert("followupSuggestions", { createdAt: 1, lastMessageId: "m1", suggestions: ["Ask about the person's text"], threadId, updatedAt: 1 });

        return threadId as string;
    });

const TABLES = ["documents", "documentVersions", "presentations", "presentationSlides", "threadVariables", "followupSuggestions"] as const;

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
    it("deletes its documents, versions, slide decks, slides, variable values and suggested replies", async () => {
        const doomed = await seed("doomed");

        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({
            documents: 0,
            documentVersions: 0,
            followupSuggestions: 0,
            presentations: 0,
            presentationSlides: 0,
            threadVariables: 0,
        });
    });

    it("leaves another chat's work alone", async () => {
        const doomed = await seed("doomed");

        await seed("kept");
        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({
            documents: 1,
            documentVersions: 1,
            followupSuggestions: 1,
            presentations: 1,
            presentationSlides: 1,
            threadVariables: 1,
        });
    });

    it("leaves a page made from its document as it is", async () => {
        const doomed = await seed("doomed");
        const documentId = await harness.run(async (ctx: any) => {
            const [document] = await ctx.db.query("documents").collect();

            await ctx.db.insert("pages", {
                content: "copied text",
                contentRevision: 0,
                createdAt: 1,
                order: 1,
                revision: 0,
                searchText: "copied text",
                sourceDocumentId: document._id,
                title: "From the canvas",
                updatedAt: 1,
                userId: "u1",
            });

            return document._id as string;
        });

        await deleteThread(doomed);

        const pages = await harness.run(async (ctx: any) => await ctx.db.query("pages").collect());

        // A page is a copy: it names its source for provenance and reads nothing from it.
        expect(pages).toHaveLength(1);
        expect(pages[0]).toMatchObject({ content: "copied text", sourceDocumentId: documentId, title: "From the canvas" });
    });

    it("deletes only the rows that name the chat, whoever else the person has chats with", async () => {
        const doomed = await seed("doomed");
        const other = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "active", title: "same person, another chat", userId: "u1" });

            // The same person's rows for another chat, and a second person's rows for it: neither names the deleted chat.
            await ctx.db.insert("threadVariables", { threadId, updatedAt: 1, userId: "u1", variables: [{ name: "a", value: "kept" }] });
            await ctx.db.insert("threadVariables", { threadId, updatedAt: 1, userId: "u2", variables: [{ name: "a", value: "kept too" }] });

            return threadId as string;
        });

        await deleteThread(doomed);

        const variables = await harness.run(async (ctx: any) => await ctx.db.query("threadVariables").collect());

        expect(variables.map((row: { threadId: string }) => row.threadId)).toStrictEqual([other, other]);
    });

    it("finishes over several passes, each from the start, and leaves nothing when it is cut off between them", async () => {
        const doomed = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "active", title: "many", userId: "u1" });

            // More of each than one pass takes (`BATCH`, 100), so the delete has to come back for the rest.
            for (let index = 0; index < 105; index += 1) {
                await ctx.db.insert("documents", { content: `text ${index}`, kind: "text", threadId, title: "d", userId: "u1", version: 1 });
                await ctx.db.insert("presentations", { createdAt: 1, name: "p", threadId, title: "p", updatedAt: 1, userId: "u1" });
                await ctx.db.insert("threadVariables", { threadId, updatedAt: 1, userId: `person-${index}`, variables: [] });
            }

            return threadId as string;
        });

        // One pass, then the job dies: some rows are gone and the chat is still there to be found again.
        const first = await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { threadId: doomed }));

        expect(first.isDone).toBe(false);
        const left = await counts();

        expect(left["documents"]).toBeGreaterThan(0);
        expect(await harness.run(async (ctx: any) => (await ctx.db.get("threads", doomed)) !== null)).toBe(true);

        // The next job reads from the start and takes what is left.
        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({
            documents: 0,
            documentVersions: 0,
            followupSuggestions: 0,
            presentations: 0,
            presentationSlides: 0,
            threadVariables: 0,
        });
    });
});
