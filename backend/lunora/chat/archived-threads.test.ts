/**
 * The archived-chat search: what it returns, what it must not, and what one call costs.
 *
 * The cost pin matters: a match is decided in memory, so the read of a call must stay bounded by its page (one thread
 * walk, one project read, one session read, one device read), however long the archive is or what is searched for.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import schema from "../schema";
import { listArchivedThreads } from "./archived-threads";
import { ARCHIVED_PAGE_MAX } from "./archived-threads-logic";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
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

const OWNER = "user-owner";
const OTHER = "user-other";

const seed = async (harness: ReturnType<typeof lunoraTest>) =>
    await harness.run(async (context: any) => {
        const laptop = await context.db.insert("devices", { createdAt: 1, name: "Studio Laptop", platform: "macos", userId: OWNER });
        const billing = await context.db.insert("projects", {
            createdAt: 0,
            machineId: laptop,
            path: "/home/ada/billing-service",
            title: "Billing Rewrite",
            userId: OWNER,
        });
        const orgProject = await context.db.insert("projects", {
            createdAt: 0,
            machineId: laptop,
            organizationId: "org-1",
            path: "/home/grace/secret-folder",
            title: "Team Roadmap",
            userId: OTHER,
        });
        // In an organization the caller belongs to but is not signed in to: the session's active one is org-1.
        const otherOrgProject = await context.db.insert("projects", {
            createdAt: 0,
            machineId: laptop,
            organizationId: "org-2",
            path: "/home/grace/hiring",
            title: "Hiring Pipeline",
            userId: OTHER,
        });

        await context.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId: OWNER });
        await context.db.insert("member", { createdAt: 0, organizationId: "org-2", role: "member", userId: OWNER });

        const insertThread = async (fields: Record<string, unknown>) =>
            await context.db.insert("threads", { model: "m", status: "archived", userId: OWNER, ...fields });

        await insertThread({ archivedAt: 30, title: "Quarterly planning notes" });
        const inProject = await insertThread({ archivedAt: 20, projectId: billing, title: "Fix the invoice export" });
        const host = await insertThread({ archivedAt: 10, runner: "host", title: "Refactor the parser" });
        const locked = await insertThread({ archivedAt: 40, lockedAt: 5, projectId: billing, title: "Merger plans" });
        const inOrgProject = await insertThread({ archivedAt: 50, projectId: orgProject, title: "Roadmap review" });
        const inOtherOrgProject = await insertThread({ archivedAt: 45, projectId: otherOrgProject, title: "Interview loop" });

        await insertThread({ archivedAt: 60, deleted: true, title: "Invoice deleted" });
        await insertThread({ archivedAt: 70, deletingAt: 1, title: "Invoice being deleted" });
        await insertThread({ status: "active", title: "Invoice still active" });
        await insertThread({ title: "Invoice of someone else", userId: OTHER });

        await context.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude",
            createdAt: 1,
            deviceId: laptop,
            folderId: "f1",
            folderLabel: "parser-lab",
            hostSessionId: "s1",
            status: "ended",
            threadId: host,
            updatedAt: 1,
            userId: OWNER,
        });

        return { inOrgProject, inOtherOrgProject, inProject, locked };
    });

const run = async (harness: ReturnType<typeof lunoraTest>, args: Record<string, unknown> = {}) =>
    (await harness.withIdentity({ userId: OWNER }).query(listArchivedThreads as never, args as never)) as any;

const titles = (result: any): (string | undefined)[] => result.page.map((row: any) => row.title);

describe("listArchivedThreads", () => {
    it("lists the caller's archived chats, newest archived first, without deleted, deleting, active or foreign ones", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await seed(harness);
            const result = await run(harness);

            // The locked chat is listed as a stub, with no title.
            expect(titles(result)).toEqual([
                "Roadmap review",
                "Interview loop",
                undefined,
                "Quarterly planning notes",
                "Fix the invoice export",
                "Refactor the parser",
            ]);
            expect(result.page.map((row: any) => row.archivedAt)).toEqual([50, 45, 40, 30, 20, 10]);
        } finally {
            harness.close();
        }
    });

    it("finds a chat by its title, its project's name, the project's folder, a host session's folder and the computer's name", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await seed(harness);

            expect(titles(await run(harness, { query: "invoice" }))).toEqual(["Fix the invoice export"]);
            expect(titles(await run(harness, { query: "billing rewrite" }))).toEqual(["Fix the invoice export"]);
            expect(titles(await run(harness, { query: "/home/ada/billing" }))).toEqual(["Fix the invoice export"]);
            expect(titles(await run(harness, { query: "parser-lab" }))).toEqual(["Refactor the parser"]);
            // Both the project's machine and the host session's computer carry the name.
            expect(titles(await run(harness, { query: "studio laptop" })).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
                "Fix the invoice export",
                "Refactor the parser",
            ]);
        } finally {
            harness.close();
        }
    });

    it("shows each row its project, folder and computer", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);
            const result = await run(harness, { query: "invoice" });

            expect(result.page).toHaveLength(1);
            expect(result.page[0]).toMatchObject({
                computerName: "Studio Laptop",
                folder: "/home/ada/billing-service",
                isLocked: false,
                projectTitle: "Billing Rewrite",
                threadId: ids.inProject,
            });
        } finally {
            harness.close();
        }
    });

    it("lists a locked chat as a stub that no search finds, by its title or by where it sits", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);

            const merger = await run(harness, { query: "merger" });
            const everything = await run(harness);
            const row = everything.page.find((entry: any) => entry.threadId === ids.locked);

            expect(merger.page).toEqual([]);
            // The locked chat sits in "Billing Rewrite" too: the search answers with the open chat alone.
            expect(titles(await run(harness, { query: "billing" }))).toEqual(["Fix the invoice export"]);

            expect(row).toEqual({ archivedAt: 40, isLocked: true, threadId: ids.locked });
        } finally {
            harness.close();
        }
    });

    it("does not match another member's project folder or computer, which belong to its owner alone", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);

            const byFolder = await run(harness, { query: "secret-folder" });
            const byTitle = await run(harness, { query: "roadmap" });
            const row = byTitle.page.find((entry: any) => entry.threadId === ids.inOrgProject);

            expect(byFolder.page).toEqual([]);

            expect(row?.folder).toBeUndefined();
            expect(row?.computerName).toBeUndefined();
        } finally {
            harness.close();
        }
    });

    it("names a project of another organization the caller belongs to, without its owner's folder or computer", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await seed(harness);
            const result = await run(harness, { query: "hiring pipeline" });

            expect(result.page).toEqual([
                { archivedAt: 45, isLocked: false, projectTitle: "Hiring Pipeline", threadId: ids.inOtherOrgProject, title: "Interview loop" },
            ]);
        } finally {
            harness.close();
        }
    });

    it("reads only the caller's own archive: a user with no archived chats gets none, whoever else has some", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await seed(harness);
            const result = (await harness.withIdentity({ userId: "user-nobody" }).query(listArchivedThreads as never, {} as never)) as any;

            expect(result.page).toEqual([]);
        } finally {
            harness.close();
        }
    });

    it("walks a long archive in capped pages and says when older chats were left unread", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                // Restored from the trash (`deleted: false`), never trashed (unset) and in the trash: the walk crosses the first two, skips the third.
                for (let index = 0; index < ARCHIVED_PAGE_MAX + 20; index += 1) {
                    await context.db.insert("threads", {
                        archivedAt: index,
                        model: "m",
                        status: "archived",
                        title: `chat ${String(index)}`,
                        userId: OWNER,
                        ...(index % 2 === 0 && { deleted: false }),
                    });
                }

                for (let index = 0; index < 10; index += 1) {
                    await context.db.insert("threads", { deleted: true, model: "m", status: "archived", title: `trashed ${String(index)}`, userId: OWNER });
                }
            });

            const first = await run(harness, { paginationOpts: { cursor: null, numItems: 1_000_000 } });

            expect(first.scanned).toBe(ARCHIVED_PAGE_MAX);
            expect(first.isDone).toBe(false);

            const second = await run(harness, { paginationOpts: { cursor: first.continueCursor, numItems: 1_000_000 } });

            expect(second.scanned).toBe(20);
            expect(second.isDone).toBe(true);

            const listed = [...titles(first), ...titles(second)];

            expect(listed).toHaveLength(ARCHIVED_PAGE_MAX + 20);
            expect(new Set(listed).size).toBe(ARCHIVED_PAGE_MAX + 20);
            expect(listed.some((title) => title?.startsWith("trashed") === true)).toBe(false);
        } finally {
            harness.close();
        }
    });

    it("reads a bounded number of statements for a page, whatever it searches for", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await seed(harness);
            const { cost } = await measureDb(async () => await run(harness, { query: "invoice" }));

            // One thread walk, one project read, one membership read for the projects of other people, one session read, one device read,
            // one read of the chats kept from deletion.
            expect(cost.statements, JSON.stringify(cost.byTable)).toBe(6);
            expect(cost.global, JSON.stringify(cost.byTable)).toBe(2);
        } finally {
            harness.close();
        }
    });

    it("walks the archive in its index's order, never sorting every archived chat to take a page", async () => {
        const harness = lunoraTest(schema as never);
        const plan: string[] = [];

        try {
            await seed(harness);

            const { prepare } = DatabaseSync.prototype;
            const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function explained(this: DatabaseSync, sql: string) {
                if (sql.includes('FROM "threads"')) {
                    plan.push(
                        ...prepare
                            .call(this, `EXPLAIN QUERY PLAN ${sql}`)
                            .all()
                            .map((step) => String(step.detail)),
                    );
                }

                return prepare.call(this, sql);
            });

            try {
                await run(harness, { query: "invoice" });
            } finally {
                spy.mockRestore();
            }

            expect(plan.join(" | ")).toContain("threads_by_user_and_status");
            expect(plan.join(" | ")).not.toContain("TEMP B-TREE");
        } finally {
            harness.close();
        }
    });
});
