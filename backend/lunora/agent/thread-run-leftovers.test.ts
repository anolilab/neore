/**
 * A deleted chat takes along what its runs left in other modules: the browser and sandbox sessions with their logs (the addresses visited, the
 * commands and what they printed), its links to knowledge collections and the log of skills run in it. Another chat's rows, another person's
 * and a bot's own computer stay.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSession as createBrowserSession, logAction as logBrowserAction } from "../browser/functions";
import { createSession as createSandboxSession, logAction as logSandboxAction } from "../sandbox/functions";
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

const TABLES = ["browserSessions", "browserActions", "sandboxSessions", "sandboxActions", "knowledgeCollectionLinks", "skillInvocations"] as const;

/** A chat of `userId` with one row of each table, and `extra` more actions on each session so a log can outgrow one batch. */
const seed = async (userId: string, name: string, extra = 0): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title: name, userId });
        const browserId = await ctx.db.insert("browserSessions", {
            currentUrl: "https://example.test/private",
            lastActivityAt: 1,
            startedAt: 1,
            status: "active",
            threadId,
            userId,
        });
        const sandboxId = await ctx.db.insert("sandboxSessions", {
            lastActivityAt: 1,
            sandboxId: `box-${name}`,
            startedAt: 1,
            status: "terminated",
            threadId,
            userId,
        });

        for (let index = 0; index <= extra; index += 1) {
            await ctx.db.insert("browserActions", { action: "navigate", sessionId: browserId, success: 1, timestamp: index });
            await ctx.db.insert("sandboxActions", {
                action: "exec",
                command: "ls",
                sessionId: sandboxId,
                stdout: "private output",
                success: 1,
                timestamp: index,
            });
        }

        const collectionId = await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: `notes-${name}`, updatedAt: 1, userId });

        await ctx.db.insert("knowledgeCollectionLinks", { addedAt: 1, collectionId, threadId, userId });

        const skillId = await ctx.db.insert("skills", {
            description: "d",
            instructions: "i",
            name,
            slug: `skill-${name}`,
            source: { type: "editor" },
            userId,
        });

        await ctx.db.insert("skillInvocations", { createdAt: 1, skillId, status: "done", threadId, trigger: "chat", userId });

        return threadId as string;
    });

const counts = async (): Promise<Record<string, number>> =>
    await harness.run(async (ctx: any) => {
        const result: Record<string, number> = {};

        for (const table of TABLES) {
            const rows = await ctx.db.query(table).collect();

            result[table] = rows.length;
        }

        return result;
    });

const deleteThread = async (threadId: string): Promise<number> => {
    let cursor: string | null | undefined;

    for (let round = 1; round <= 20; round += 1) {
        const page = await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { cursor: cursor ?? undefined, threadId }));

        if (page.isDone) {
            return round;
        }

        cursor = page.cursor;
    }

    throw new Error("the chat's deletion did not finish in 20 pages");
};

describe("deleting a chat that ran a browser, a sandbox, skills and knowledge", () => {
    it("deletes its sessions and their logs, its knowledge links and its skill log", async () => {
        const doomed = await seed("owner", "doomed");

        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({
            browserActions: 0,
            browserSessions: 0,
            knowledgeCollectionLinks: 0,
            sandboxActions: 0,
            sandboxSessions: 0,
            skillInvocations: 0,
        });
    });

    it("leaves the same person's other chat and another person's chat alone", async () => {
        const doomed = await seed("owner", "doomed");

        await seed("owner", "same-owner");
        await seed("stranger", "stranger");
        await deleteThread(doomed);

        expect(await counts()).toStrictEqual({
            browserActions: 2,
            browserSessions: 2,
            knowledgeCollectionLinks: 2,
            sandboxActions: 2,
            sandboxSessions: 2,
            skillInvocations: 2,
        });
    });

    it("keeps the collection a link pointed at, and the skill an invocation named", async () => {
        const doomed = await seed("owner", "doomed");

        await deleteThread(doomed);

        const left = await harness.run(async (ctx: any) => {
            const collections = await ctx.db.knowledgeCollections.findMany({});
            const skills = await ctx.db.skills.findMany({});

            return { collections: collections.page.length, skills: skills.page.length };
        });

        expect(left).toStrictEqual({ collections: 1, skills: 1 });
    });

    it("leaves a bot's own computer, which names no chat", async () => {
        const doomed = await seed("owner", "doomed");

        await harness.run(async (ctx: any) => {
            const botId = await ctx.db.insert("bots", {
                computerEnabled: true,
                createdAt: 1,
                instructions: "",
                model: "test-model",
                name: "bot",
                updatedAt: 1,
                userId: "owner",
            });

            await ctx.db.insert("sandboxSessions", { botId, lastActivityAt: 1, sandboxId: "bot-box", startedAt: 1, status: "paused", userId: "owner" });
        });
        await deleteThread(doomed);

        const sessions = await harness.run(async (ctx: any) => await ctx.db.query("sandboxSessions").collect());

        expect(sessions.map((row: { sandboxId: string }) => row.sandboxId)).toStrictEqual(["bot-box"]);
    });

    it("has a computer that may still run killed by a job that carries its id, and none for one that has ended", async () => {
        const doomed = await seed("owner", "doomed");

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("sandboxSessions", {
                lastActivityAt: 1,
                sandboxId: "still-up",
                startedAt: 1,
                status: "active",
                threadId: doomed,
                userId: "owner",
            });
        });
        await deleteThread(doomed);

        const kills = harness.scheduler.list().filter((job) => job.functionPath?.includes("killSandboxById") === true);

        expect(kills.map((job) => (job.args as { sandboxId: string }).sandboxId)).toStrictEqual(["still-up"]);
    });

    it("takes every action of a log longer than one batch, over several pages", async () => {
        const doomed = await seed("owner", "doomed", 230);
        const other = await seed("owner", "other", 3);

        expect(await deleteThread(doomed)).toBeGreaterThan(1);

        const left = await counts();

        expect(left["browserActions"]).toBe(4);
        expect(left["sandboxActions"]).toBe(4);
        expect(left["browserSessions"]).toBe(1);
        expect(await harness.run(async (ctx: any) => (await ctx.db.get("threads", other)) !== null)).toBe(true);
    });
});

describe("a run that outlives its chat's deletion", () => {
    it("writes no log row for a session the delete took", async () => {
        const doomed = await seed("owner", "doomed");
        const sessions = await harness.run(async (ctx: any) => {
            const browser = await ctx.db.query("browserSessions").first();
            const sandbox = await ctx.db.query("sandboxSessions").first();

            return { browser: browser._id as string, sandbox: sandbox._id as string };
        });

        await deleteThread(doomed);
        await harness.run(async (ctx: any) => {
            await ctx.runMutation(logBrowserAction, {
                action: "navigate",
                sessionId: sessions.browser,
                startedAt: 1,
                startedWithProviderSessionId: null,
                success: true,
                target: "https://example.test/late",
            });
            await ctx.runMutation(logSandboxAction, { action: "exec", sessionId: sessions.sandbox, stdout: "late output", success: true });
        });

        expect(await counts()).toMatchObject({ browserActions: 0, sandboxActions: 0 });
    });

    it("starts no session in a chat that is gone or being deleted", async () => {
        const doomed = await seed("owner", "doomed");

        await deleteThread(doomed);

        const attempts = await harness.run(async (ctx: any) => {
            const refused = async (run: () => Promise<unknown>): Promise<boolean> => {
                try {
                    await run();

                    return false;
                } catch {
                    return true;
                }
            };

            return [
                await refused(async () => await ctx.runMutation(createBrowserSession, { threadId: doomed, userId: "owner" })),
                await refused(async () => await ctx.runMutation(createSandboxSession, { threadId: doomed, userId: "owner" })),
            ];
        });

        expect(attempts).toStrictEqual([true, true]);
        expect(await counts()).toMatchObject({ browserSessions: 0, sandboxSessions: 0 });
    });

    it("starts a session in a live chat", async () => {
        const live = await seed("owner", "live");

        const created = await harness.run(async (ctx: any) => [
            await ctx.runMutation(createBrowserSession, { threadId: live, userId: "owner" }),
            await ctx.runMutation(createSandboxSession, { threadId: live, userId: "owner" }),
        ]);

        expect(created).toHaveLength(2);
    });
});

describe("deleting a chat whose sandboxes printed a lot", () => {
    it("reads a bounded number of log rows in a page, whatever the number of sessions", async () => {
        const doomed = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "active", title: "noisy", userId: "owner" });
            const output = "x".repeat(50_000);

            for (let session = 0; session < 4; session += 1) {
                const sessionId = await ctx.db.insert("sandboxSessions", {
                    lastActivityAt: 1,
                    startedAt: 1,
                    status: "terminated",
                    threadId,
                    userId: "owner",
                });

                for (let index = 0; index < 30; index += 1) {
                    await ctx.db.insert("sandboxActions", { action: "exec", sessionId, stderr: output, stdout: output, success: 1, timestamp: index });
                }
            }

            return threadId as string;
        });

        // 120 rows of 100 KB: one page takes at most the budget of 40, and the delete goes on over the next pages.
        await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { threadId: doomed }));

        const afterFirst = await counts();

        expect(120 - (afterFirst["sandboxActions"] ?? 0)).toBeLessThanOrEqual(40);
        expect(afterFirst["sandboxActions"]).toBeGreaterThan(0);

        await deleteThread(doomed);

        expect(await counts()).toMatchObject({ sandboxActions: 0, sandboxSessions: 0 });
    });
});
