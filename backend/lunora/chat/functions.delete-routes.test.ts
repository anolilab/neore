/**
 * Deleting a thread drops the share routes its publication left in
 * `shardRoutes`; only the share toggle removed them before.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import { internalMutation } from "../_generated/server";
import { restoreThread } from "../agent/threads";
import schema from "../schema";
import { deleteThread, deleteThreadOfOwner, deleteThreads, hardDeleteThread, softDeleteThread } from "./functions";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "acp_functions", await import("../acp/functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "agent_followup_suggestions", await import("../agent/followup-suggestions"));
    registerModule(registry, "lib_document_history", await import("../lib/document-history"));
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      email: `${context.auth.userId}@example.com`,
                      id: context.auth.userId,
                      isAdmin: false,
                      name: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const OWNER = "owner";
const STRANGER = "stranger";

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);

/** A thread published under `token`, with the two routes the share toggle writes. */
const publicThread = async (token: string, userId = OWNER): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const threadId = (await ctx.db.insert("threads", { isPublic: true, publicAccessToken: token, status: "active", title: "T", userId })) as string;

        await ctx.db.insert("shardRoutes", { createdAt: Date.now(), key: `thread-public:${token}`, ownerId: userId });
        await ctx.db.insert("shardRoutes", { createdAt: Date.now(), key: `thread-share:${threadId}`, ownerId: userId });

        return threadId;
    });

const routeKeys = async (): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.shardRoutes.findMany({});

        return (page as { key: string }[]).map((row) => row.key).toSorted((a, b) => a.localeCompare(b));
    });

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("share routes of a deleted thread", () => {
    it("deleteThread removes the thread-public and thread-share routes", async () => {
        const threadId = await publicThread("tok-1");
        const other = await publicThread("tok-2");

        await as(OWNER).mutation(deleteThread as never, { threadId } as never);

        await expect(routeKeys()).resolves.toEqual([`thread-public:tok-2`, `thread-share:${other}`]);
    });

    it("deleteThreads removes the routes of the threads that went, and keeps a stranger's", async () => {
        const mine = await publicThread("tok-1");
        const theirs = await publicThread("tok-2", STRANGER);

        await expect(as(OWNER).mutation(deleteThreads as never, { threadIds: [mine, mine, theirs] } as never)).resolves.toMatchObject({ deletedCount: 1 });

        await expect(routeKeys()).resolves.toEqual([`thread-public:tok-2`, `thread-share:${theirs}`]);
    });

    it("deleteThreads deletes the first chat itself and gives the others a job each, which deletes them the same way and records each once", async () => {
        const mine: string[] = [];

        for (let index = 0; index < 8; index += 1) {
            mine.push(await publicThread(`tok-${String(index)}`));
        }

        await expect(as(OWNER).mutation(deleteThreads as never, { threadIds: mine } as never)).resolves.toMatchObject({ deletedCount: 8 });

        const jobs = harness.scheduler.list().filter((job: any) => job.args.userId === OWNER && job.args.threadId !== undefined);

        expect(jobs.map((job: any) => job.args)).toStrictEqual(
            mine.slice(1).map((threadId) => {
                return { threadId, userId: OWNER };
            }),
        );

        // The same chats asked for twice: a job that finds the chat gone, or going, adds nothing.
        for (const job of [...jobs, ...jobs]) {
            await harness.run(async (ctx: any) => await ctx.runMutation(deleteThreadOfOwner, (job as any).args));
        }

        await expect(routeKeys()).resolves.toEqual([]);
    });

    /** Runs `work` with a registered procedure replaced by one that throws. */
    const withFailing = async (name: string, work: () => Promise<void>): Promise<void> => {
        const real = registry.get(name);

        registry.set(
            name,
            internalMutation.input({}).mutation(async () => {
                throw new Error("the database is down");
            }),
        );

        try {
            await work();
        } finally {
            registry.set(name, real);
        }
    };

    it("deletes the batch although one chat's history entry could not be written", async () => {
        const mine = [await publicThread("tok-1"), await publicThread("tok-2")];

        await withFailing("lib_document_history:recordHistory", async () => {
            await expect(as(OWNER).mutation(deleteThreads as never, { threadIds: mine } as never)).resolves.toMatchObject({ deletedCount: 2 });
        });
        await expect(harness.run(async (ctx: any) => await ctx.db.get("threads", mine[0]))).resolves.toBeNull();
        expect(harness.scheduler.list().filter((job: any) => job.args.threadId === mine[1])).toHaveLength(1);
    });

    it("keeps a chat closed whose delete failed after it began, and finishes it by a job", async () => {
        const threadId = await publicThread("tok-1");

        await withFailing("agent_threads:deleteAllForThreadIdAsync", async () => {
            await expect(as(OWNER).mutation(deleteThreads as never, { threadIds: [threadId] } as never)).resolves.toMatchObject({ deletedCount: 1 });
        });

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(thread?.deletingAt).toBeTypeOf("number");
        expect(harness.scheduler.list().filter((job: any) => job.args.threadId === threadId)).toHaveLength(1);
    });

    it("deleting a thread that was never public touches no route", async () => {
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER }));

        await as(OWNER).mutation(deleteThread as never, { threadId } as never);

        await expect(routeKeys()).resolves.toEqual([]);
    });

    it("hardDeleteThread, run after a soft delete, removes the routes too", async () => {
        const threadId = await publicThread("tok-1");
        const other = await publicThread("tok-2");

        await as(OWNER).mutation(softDeleteThread as never, { threadId } as never);
        await expect(routeKeys()).resolves.toContain("thread-public:tok-1");

        // Internal procedures are unreachable from the harness boundary; call it the way the scheduler does.
        await harness.run(async (ctx: any) => await ctx.runMutation(hardDeleteThread, { threadId }));

        await expect(routeKeys()).resolves.toEqual([`thread-public:tok-2`, `thread-share:${other}`]);
    });

    describe("a trashed chat's delayed delete", () => {
        const trash = async (threadId: string) => {
            await as(OWNER).mutation(softDeleteThread as never, { threadId } as never);

            const jobs = harness.scheduler.list().filter((job: any) => job.args.threadId === threadId);

            return jobs.at(-1)!.args as { threadId: string; trashedAt?: number };
        };
        const restore = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.runMutation(restoreThread, { threadId }));
        const runDelete = async (args: { threadId: string; trashedAt?: number }) =>
            await harness.run(async (ctx: any) => {
                await ctx.runMutation(hardDeleteThread, args);

                const thread = await ctx.db.get("threads", args.threadId);

                return thread !== null && thread.deletingAt === undefined ? "kept" : "deleted";
            });

        beforeEach(() => {
            vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("leaves a restored chat alone, also when the job is one an older version scheduled", async () => {
            const threadId = await publicThread("tok-1");
            const job = await trash(threadId);

            await restore(threadId);

            await expect(runDelete(job)).resolves.toBe("kept");
            await expect(runDelete({ threadId })).resolves.toBe("kept");
            await expect(routeKeys()).resolves.toContain("thread-public:tok-1");
        });

        it("deletes a chat trashed again only with the second job", async () => {
            const threadId = await publicThread("tok-1");
            const first = await trash(threadId);

            await restore(threadId);
            vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));

            const second = await trash(threadId);

            await expect(runDelete(first)).resolves.toBe("kept");
            await expect(runDelete(second)).resolves.toBe("deleted");
        });
    });
});
