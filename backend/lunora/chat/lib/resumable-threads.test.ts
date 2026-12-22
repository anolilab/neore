/**
 * Which chats the sidebar may call idle (`getResumableThreadIds`): the chats a recurring task keeps writing to and the ones a
 * running pull request watch wakes, for the caller only, and never an answer that may have missed one.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ACTIVE_PULL_REQUEST_WATCHES } from "../../source-control/pr-watch";
import { MAX_RECURRING_TASKS_PER_USER } from "../../tasks/logic";
import schema from "../../schema";
import { getResumableThreadIds } from "../composite";
import { collectResumableThreadIds } from "./resumable-threads";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";

let harness: ReturnType<typeof lunoraTest>;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addThread = (userId: string): Promise<string> =>
    run(async (ctx) => (await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "chat", updatedAt: 1, userId })) as string);

const addTask = (userId: string, fields: Record<string, unknown>) =>
    run(async (ctx) =>
        ctx.db.insert("tasks", {
            attemptCount: 0,
            createdAt: 1,
            dependsOn: [],
            instructions: "x",
            maxRepairRounds: 1,
            recurring: false,
            status: "todo",
            title: "task",
            updatedAt: 1,
            userId,
            ...fields,
        }),
    );

const addLink = (userId: string, threadId: string, fields: Record<string, unknown> = {}) =>
    run(async (ctx) =>
        ctx.db.insert("pullRequestThreads", {
            createdAt: 1,
            kind: "linked",
            number: 1,
            repository: "octo/hello",
            threadId,
            title: "pull",
            url: "https://github.com/octo/hello/pull/1",
            userId,
            ...fields,
        }),
    );

const resumableFor = async (userId: string): Promise<{ complete: boolean; threadIds: string[] }> =>
    (await harness.withIdentity({ userId } as never).query(getResumableThreadIds as never, {} as never)) as never;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

describe("collectResumableThreadIds", () => {
    const cap = { taskCap: 2, watchCap: 2 };

    it("names the chat of a recurring task that keeps one, for either destination", () => {
        const answer = collectResumableThreadIds({
            ...cap,
            links: [],
            tasks: [
                { lastRunThreadId: "a", recurring: true, runDestination: "continue_thread" },
                { lastRunThreadId: "b", recurring: true, runDestination: "fresh_context" },
            ],
        });

        expect(answer).toEqual({ complete: true, threadIds: ["a", "b"] });
    });

    it("leaves out a task that starts a new chat each run, one that has not run, and one that is not recurring", () => {
        const answer = collectResumableThreadIds({
            ...cap,
            links: [],
            tasks: [
                { lastRunThreadId: "a", recurring: true, runDestination: "new_thread" },
                { lastRunThreadId: "b", recurring: true },
                { recurring: true, runDestination: "continue_thread" },
                { lastRunThreadId: "c", recurring: false, runDestination: "continue_thread" },
            ],
        });

        expect(answer.threadIds).toEqual([]);
    });

    it("names the chat of a running watch only, and each chat once", () => {
        const answer = collectResumableThreadIds({
            ...cap,
            links: [{ threadId: "a", watchActive: true }, { threadId: "b", watchActive: false }, { threadId: "c" }],
            tasks: [{ lastRunThreadId: "a", recurring: true, runDestination: "continue_thread" }],
        });

        expect(answer.threadIds).toEqual(["a"]);
    });

    it("is incomplete once a read passed its cap", () => {
        const link = { threadId: "a", watchActive: true };

        expect(collectResumableThreadIds({ ...cap, links: [link, link], tasks: [] }).complete).toBe(true);
        expect(collectResumableThreadIds({ ...cap, links: [link, link, link], tasks: [] }).complete).toBe(false);
        expect(collectResumableThreadIds({ ...cap, links: [], tasks: [{ recurring: true }, { recurring: true }, { recurring: true }] }).complete).toBe(false);
    });
});

describe("getResumableThreadIds", () => {
    it("answers the caller's chats a recurring task keeps or a running watch wakes", async () => {
        const kept = await addThread(OWNER);
        const fresh = await addThread(OWNER);
        const watched = await addThread(OWNER);

        await addThread(OWNER);
        await addTask(OWNER, { cronExpression: "0 9 * * *", lastRunThreadId: kept, recurring: true, runDestination: "continue_thread" });
        await addTask(OWNER, { cronExpression: "0 9 * * *", lastRunThreadId: fresh, recurring: true, runDestination: "fresh_context" });
        await addLink(OWNER, watched, { watchActive: true });

        const answer = await resumableFor(OWNER);

        expect(answer.complete).toBe(true);
        expect(new Set(answer.threadIds)).toEqual(new Set([fresh, kept, watched]));
    });

    it("ignores a stopped watch and a task that starts a new chat every run", async () => {
        const stopped = await addThread(OWNER);
        const spawning = await addThread(OWNER);

        await addLink(OWNER, stopped, { watch: undefined, watchActive: false });
        await addTask(OWNER, { cronExpression: "0 9 * * *", lastRunThreadId: spawning, recurring: true, runDestination: "new_thread" });

        expect(await resumableFor(OWNER)).toEqual({ complete: true, threadIds: [] });
    });

    it("never answers another person's tasks or watches", async () => {
        const theirs = await addThread(OTHER);

        await addTask(OTHER, { cronExpression: "0 9 * * *", lastRunThreadId: theirs, recurring: true, runDestination: "continue_thread" });
        await addLink(OTHER, theirs, { watchActive: true });

        expect(await resumableFor(OWNER)).toEqual({ complete: true, threadIds: [] });
    });

    it("says it is incomplete when the person is past the watch cap", async () => {
        for (let index = 0; index <= MAX_ACTIVE_PULL_REQUEST_WATCHES; index += 1) {
            await addLink(OWNER, await addThread(OWNER), { number: index + 1, watchActive: true });
        }

        const answer = await resumableFor(OWNER);

        expect(answer.complete).toBe(false);
        expect(answer.threadIds.length).toBeLessThanOrEqual(MAX_ACTIVE_PULL_REQUEST_WATCHES + 1);
    });

    it("says it is incomplete when the person is past the recurring task cap", async () => {
        const thread = await addThread(OWNER);

        for (let index = 0; index <= MAX_RECURRING_TASKS_PER_USER; index += 1) {
            await addTask(OWNER, { cronExpression: "0 9 * * *", lastRunThreadId: thread, recurring: true, runDestination: "continue_thread" });
        }

        const answer = await resumableFor(OWNER);

        expect(answer.complete).toBe(false);
    });
});
