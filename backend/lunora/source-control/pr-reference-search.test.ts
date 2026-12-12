/**
 * A search that names a pull request lists the caller's threads linked to it first: the palette's lookup
 * (`findThreadsByReference`) and the sidebar's `searchThreads`, through the real procedures and tables.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { findThreadsByReference } from "./pr-threads";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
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

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("../chat/functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 60_000);

const A = "user-a";
const B = "user-b";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId });

const thread = async (owner: string, title: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { mode: "text", status: "active", title, userId: owner, ...extra }));

const link = async (owner: string, threadId: string, repo: string, number: number, createdAt: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("pullRequestThreads", {
            createdAt,
            kind: "attached",
            number,
            repository: repo,
            threadId,
            title: "stored title",
            url: `https://github.com/${repo}/pull/${String(number)}`,
            userId: owner,
        });
    });
};

const find = async (userId: string, query: string): Promise<any[]> => await as(userId).query(findThreadsByReference as never, { query } as never);

describe("findThreadsByReference", () => {
    it("lists every repository's thread for a bare number, newest link first, and narrows to one repository when named", async () => {
        const older = await thread(A, "Hello work");
        const newer = await thread(A, "Other work");

        await link(A, older, "octo/hello", 12, 1);
        await link(A, newer, "octo/other", 12, 2);

        for (const query of ["12", "#12", "pr 12"]) {
            const hits = await find(A, query);

            expect(hits.map((hit) => hit.threadId)).toStrictEqual([newer, older]);
        }

        expect(await find(A, "Octo/Hello#12")).toStrictEqual([{ archived: false, number: 12, repository: "octo/hello", threadId: older, title: "Hello work" }]);
        const fromLink = await find(A, "https://github.com/octo/other/pull/12/files");

        expect(fromLink.map((hit) => hit.threadId)).toStrictEqual([newer]);
    });

    it("lists a thread once when it holds several links to the pull request", async () => {
        const threadId = await thread(A, "Twice");

        await link(A, threadId, "octo/hello", 7, 1);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 2,
                kind: "opened",
                number: 7,
                repository: "octo/hello",
                threadId,
                title: "t",
                url: "https://github.com/octo/hello/pull/7",
                userId: A,
            });
        });

        const hits = await find(A, "7");

        expect(hits.map((hit) => hit.threadId)).toStrictEqual([threadId]);
    });

    it("leaves out deleted, temporary and locked threads, and another person's links", async () => {
        const deleted = await thread(A, "Deleted", { deleted: true });
        const temporary = await thread(A, "Temporary", { isTemporary: true });
        const locked = await thread(A, "Locked", { lockedAt: 1 });
        const theirs = await thread(B, "Theirs");

        await link(A, deleted, "octo/hello", 9, 1);
        await link(A, temporary, "octo/hello", 9, 2);
        await link(A, locked, "octo/hello", 9, 3);
        await link(B, theirs, "octo/hello", 9, 4);

        expect(await find(A, "9")).toStrictEqual([]);
        const theirHits = await find(B, "9");

        expect(theirHits.map((hit) => hit.threadId)).toStrictEqual([theirs]);
    });

    it("finds nothing for a query that is not wholly a reference", async () => {
        const threadId = await thread(A, "Work");

        await link(A, threadId, "octo/hello", 5, 1);

        expect(await find(A, "fix 5")).toStrictEqual([]);
    });

    it("says when the linked thread is archived", async () => {
        const threadId = await thread(A, "Done", { status: "archived" });

        await link(A, threadId, "octo/hello", 3, 1);

        expect(await find(A, "3")).toMatchObject([{ archived: true, threadId }]);
    });
});

describe("searchThreads with a pull request reference", () => {
    const search = async (searchQuery: string): Promise<any> =>
        await as(A).query(
            registry.get("chat_functions:searchThreads") as never,
            { includeLinkedPullRequests: true, paginationOpts: { cursor: null, numItems: 20 }, searchQuery } as never,
        );

    it("lists the linked thread first, marked with its pull request, ahead of the short-query title filter", async () => {
        const linked = await thread(A, "Refactor the parser");

        await thread(A, "Ticket 42 notes");
        await link(A, linked, "octo/hello", 42, 1);

        const result = await search("42");

        expect(result.page[0]).toMatchObject({ _id: linked, linkedPullRequest: { number: 42, repository: "octo/hello" } });
        // The title matches still follow it.
        expect(result.page.map((row: any) => row.title)).toStrictEqual(["Refactor the parser", "Ticket 42 notes"]);
    });

    it("keeps to the workspace the sidebar searches", async () => {
        const personal = await thread(A, "Personal work");
        const team = await thread(A, "Team work", { organizationId: "org-1" });

        await link(A, personal, "octo/hello", 8, 1);
        await link(A, team, "octo/hello", 8, 2);

        const inTeam = await as(A).query(
            registry.get("chat_functions:searchThreads") as never,
            {
                includeLinkedPullRequests: true,
                organizationId: "org-1",
                paginationOpts: { cursor: null, numItems: 20 },
                searchQuery: "8",
            } as never,
        );
        const inPersonal = await as(A).query(
            registry.get("chat_functions:searchThreads") as never,
            {
                includeLinkedPullRequests: true,
                organizationId: null,
                paginationOpts: { cursor: null, numItems: 20 },
                searchQuery: "8",
            } as never,
        );

        expect((inTeam as any).page.filter((row: any) => row.linkedPullRequest).map((row: any) => row._id)).toStrictEqual([team]);
        expect((inPersonal as any).page.filter((row: any) => row.linkedPullRequest).map((row: any) => row._id)).toStrictEqual([personal]);
    });

    it("lists no linked thread for a caller that does not ask for them, as the composer's picker", async () => {
        const linked = await thread(A, "Refactor the parser");
        const titled = await thread(A, "Ticket 42 notes");

        await link(A, linked, "octo/hello", 42, 1);

        const result: any = await as(A).query(
            registry.get("chat_functions:searchThreads") as never,
            {
                paginationOpts: { cursor: null, numItems: 20 },
                searchQuery: "42",
            } as never,
        );

        expect(result.page.map((row: any) => row._id)).toStrictEqual([titled]);
    });

    it("searches titles as before when nothing is linked to the number", async () => {
        const titled = await thread(A, "Ticket 42 notes");

        const result = await search("42");

        expect(result.page.map((row: any) => row._id)).toStrictEqual([titled]);
        expect(result.page[0].linkedPullRequest).toBeUndefined();
    });
});
