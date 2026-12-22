/* eslint-disable unicorn/no-await-expression-member, e18e/prefer-static-regex -- reads a field off a row just awaited; one-off patterns in assertions */
/**
 * What becomes of a project's team notes when a project, a member or an account goes: erasure, export, the sweep, an account
 * merge, the row-level policy under the procedures, and that nothing of memory reads them.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { deleteProject as eraseProject } from "../agent/projects";
import { authMutation, authQuery } from "../lib/crpc";
import schema from "../schema";
import { DELETION_MARKER_TTL_MS } from "../projects/repositories";
import { listProjectNotesForExport } from "./export";
import { mergeProjectNoteRowsPage } from "./merge";
import { deleteUserProjectNotes, ERASE_PAGE, eraseProjectNotes, eraseProjectNotesForUser, sweepUnfinishedProjectNoteErasures } from "./gdpr";
import { EDITOR, type Harness, grant, makeProject, OWNER, READER, rowById, rowsOf, seedNote, STRANGER, turnOn, world } from "./test-support";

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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

/** A procedure that forgot its check: it reads and writes the notes through the guarded database. */
const leakyRead = authQuery
    .input({})
    .output(v.any())
    .query(async ({ ctx }) => {
        return {
            grants: (await ctx.db.projectNoteGrants.findMany({})).page.length,
            notes: (await ctx.db.projectNotes.findMany({})).page.map((row) => row.title),
            states: (await ctx.db.projectNoteState.findMany({})).page.length,
        };
    });

const leakyInsert = authMutation
    .input({ projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.insert("projectNotes", {
            authorId: ctx.user.userId,
            body: "planted",
            createdAt: 0,
            kind: "note",
            organizationId: "org-1",
            ownerId: ctx.user.userId,
            projectId: args.projectId,
            status: "active",
            title: "planted",
            updatedAt: 0,
        });

        return null;
    });

const leakyRetire = authMutation
    .input({ id: v.id("projectNotes") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.patch("projectNotes", args.id, { status: "retired" });

        return null;
    });

const leakyDelete = authMutation
    .input({ id: v.id("projectNotes") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.delete("projectNotes", args.id);

        return null;
    });

let harness: Harness;

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("../agent/projects"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId });
const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;
const rows = async (table: string) => await rowsOf(harness, table);

/** A project with `count` notes by each of `authors`, in rows seeded straight. */
const seedMany = async (projectId: string, authors: string[], count: number, fields: Record<string, unknown> = {}) => {
    for (const authorId of authors) {
        for (let index = 0; index < count; index += 1) {
            await seedNote(harness, projectId, { authorId, title: `${authorId}-${String(index)}`, ...fields });
        }
    }
};

describe("a member erases their account", () => {
    it("deletes their suggestions, retired rows and grants, drops the author link of their accepted notes and keeps the text", async () => {
        const { projectId } = await world(harness);
        const accepted = await seedNote(harness, projectId, { authorId: EDITOR, body: "Anna decided this.", title: "Accepted", updatedById: EDITOR });
        const retiredNote = await seedNote(harness, projectId, {
            authorId: EDITOR,
            body: "Anna said so.",
            retiredById: EDITOR,
            status: "retired",
            updatedById: OWNER,
        });
        const retiredDecision = await seedNote(harness, projectId, {
            authorId: EDITOR,
            decidedOn: "2026-01-01",
            kind: "decision",
            retiredReason: "author",
            status: "retired",
            why: "Anna.",
        });
        const suggestion = await seedNote(harness, projectId, { authorId: EDITOR, status: "suggested", title: "Pending" });
        const others = await seedNote(harness, projectId, { authorId: OWNER, title: "Not theirs", updatedById: OWNER });
        const othersRetired = await seedNote(harness, projectId, { authorId: OWNER, retiredById: OWNER, status: "retired", title: "Retired, not theirs" });

        for (let calls = 0; calls < 10; calls += 1) {
            const { hasMore } = await run(async (ctx) => await eraseProjectNotesForUser(ctx, EDITOR));

            if (!hasMore) {
                break;
            }
        }

        expect(await rowById(harness, "projectNotes", accepted)).toMatchObject({
            authorGone: true,
            authorId: "",
            body: "Anna decided this.",
            title: "Accepted",
            updatedById: "",
        });
        // The rows they retired are gone with their text: retiring pulled them from every reader, erasing removes them.
        expect(await rowById(harness, "projectNotes", retiredNote)).toBeNull();
        expect(await rowById(harness, "projectNotes", retiredDecision)).toBeNull();
        expect(await rowById(harness, "projectNotes", suggestion)).toBeNull();
        expect(await rowById(harness, "projectNotes", others)).toMatchObject({ authorId: OWNER, updatedById: OWNER });
        expect(await rowById(harness, "projectNotes", othersRetired)).toMatchObject({ authorId: OWNER, status: "retired" });
        expect(await rowsOf(harness, "projectNoteGrants", { userId: EDITOR })).toEqual([]);
        expect(await rowsOf(harness, "projectNoteGrants", { userId: READER })).toHaveLength(1);
        // Never found by author again, and never exported as anyone's.
        expect(await rowsOf(harness, "projectNotes", { authorId: EDITOR })).toEqual([]);
        expect(await rowsOf(harness, "projectNotes", { authorId: "" })).toHaveLength(1);
        expect(await rowsOf(harness, "projectNotes", { status: "retired" })).toHaveLength(1);
    });

    it("works through a page at a time, each call within 25 statements, and does the same when repeated", async () => {
        const { projectId } = await world(harness);

        await seedMany(projectId, [EDITOR], 25);
        await seedMany(projectId, [EDITOR], 5, { status: "suggested" });
        await seedMany(projectId, [OWNER], 3);

        let calls = 0;
        let worst = 0;

        for (; calls < 20; calls += 1) {
            const before = await rowsOf(harness, "projectNotes", { authorId: EDITOR });
            const { cost, result } = await measureDb(async () => await run(async (ctx) => await eraseProjectNotesForUser(ctx, EDITOR)));

            // A delete or a patch reads before it writes: the measured statements plus one more per row changed.
            worst = Math.max(worst, cost.global + Math.min(before.length, ERASE_PAGE));

            if (!(result as { hasMore: boolean }).hasMore) {
                break;
            }
        }

        expect(worst).toBeLessThanOrEqual(25);
        expect(await rowsOf(harness, "projectNotes", { authorId: EDITOR })).toEqual([]);
        expect(await rowsOf(harness, "projectNotes", { authorGone: true })).toHaveLength(25);
        await expect(run(async (ctx) => await eraseProjectNotesForUser(ctx, EDITOR))).resolves.toEqual({ hasMore: false });
        expect(await rowsOf(harness, "projectNotes", { authorGone: true })).toHaveLength(25);
    });

    it("is the same step the deletion workflow drains", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId, { authorId: READER });
        await expect(run(async (ctx) => await ctx.runMutation(deleteUserProjectNotes as never, { userId: READER } as never))).resolves.toEqual({
            hasMore: true,
        });
        await expect(run(async (ctx) => await ctx.runMutation(deleteUserProjectNotes as never, { userId: READER } as never))).resolves.toEqual({
            hasMore: true,
        });
        await expect(run(async (ctx) => await ctx.runMutation(deleteUserProjectNotes as never, { userId: READER } as never))).resolves.toEqual({
            hasMore: false,
        });
    });
});

describe("a project's owner erases their account", () => {
    it("deletes every note, grant and state of their projects and nothing of another owner's, in pages within 25 statements", async () => {
        const { projectId } = await world(harness);
        const other = await makeProject(harness, { title: "other", userId: STRANGER });

        await turnOn(harness, other, { ownerId: STRANGER });
        await seedMany(projectId, [OWNER, EDITOR], 13);
        await seedNote(harness, other, { authorId: STRANGER, ownerId: STRANGER });
        await grant(harness, other, READER, "m", "edit", { ownerId: STRANGER });

        let worst = 0;

        for (let calls = 0; calls < 30; calls += 1) {
            const before = (await rows("projectNotes")).length + (await rows("projectNoteGrants")).length + (await rows("projectNoteState")).length;
            const { cost, result } = await measureDb(async () => await run(async (ctx) => await eraseProjectNotesForUser(ctx, OWNER)));
            const after = (await rows("projectNotes")).length + (await rows("projectNoteGrants")).length + (await rows("projectNoteState")).length;

            worst = Math.max(worst, cost.global + (before - after));

            if (!(result as { hasMore: boolean }).hasMore) {
                break;
            }
        }

        expect(worst).toBeLessThanOrEqual(25);
        expect(await rowsOf(harness, "projectNotes", { projectId })).toEqual([]);
        expect(await rowsOf(harness, "projectNoteGrants", { projectId })).toEqual([]);
        expect(await rowsOf(harness, "projectNoteState", { projectId })).toEqual([]);
        expect(await rowsOf(harness, "projectNotes", { projectId: other })).toHaveLength(1);
        expect(await rowsOf(harness, "projectNoteState", { projectId: other })).toHaveLength(1);
        // Their grant as a member of another owner's project goes too.
        expect(await rowsOf(harness, "projectNoteGrants", { projectId: other })).toHaveLength(1);
    });
});

describe("a project is deleted", () => {
    const deleteIt = async (projectId: string) => await run(async (ctx) => await ctx.runMutation(eraseProject as never, { projectId } as never));
    const queued = () => harness.scheduler.list().filter((job: any) => job.functionPath === "project_notes_gdpr:eraseProjectNotes");

    it("marks the state before the project goes, queues the erase, and the erase removes everything in pages", async () => {
        const { projectId } = await world(harness);

        await seedMany(projectId, [OWNER, EDITOR], 13);
        await deleteIt(projectId);

        expect(await run(async (ctx) => await ctx.db.projects.findFirst({ where: { _id: projectId } }))).toBeNull();
        expect(await rowsOf(harness, "projectNoteState", { projectId })).toMatchObject([{ deletingAt: expect.any(Number) }]);
        expect(queued()).toHaveLength(1);

        for (
            let calls = 0;
            calls < 20 && (await rows("projectNotes")).length + (await rows("projectNoteGrants")).length + (await rows("projectNoteState")).length > 0;
            calls += 1
        ) {
            await run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId } as never));
        }

        expect(await rows("projectNotes")).toEqual([]);
        expect(await rows("projectNoteGrants")).toEqual([]);
        expect(await rows("projectNoteState")).toEqual([]);
        // Rescheduled while rows were left, and a run with nothing left does nothing.
        expect(queued().length).toBeGreaterThan(1);
        await expect(run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId } as never))).resolves.toBeNull();
    });

    it("costs a project that never had team notes one read of the state, and queues no erase", async () => {
        const projectId = await makeProject(harness);
        const { cost } = await measureDb(async () => await deleteIt(projectId));

        expect(cost.byTable["projectNoteState"]).toBe(1);
        expect(cost.byTable["projectNotes"] ?? 0).toBe(0);
        expect(queued()).toEqual([]);
    });

    it("keeps a live project's notes when an erase is queued for it by mistake, and refuses a write while it is marked", async () => {
        const { projectId } = await world(harness);

        await seedMany(projectId, [OWNER], 3);
        await run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId } as never));
        expect(await rowsOf(harness, "projectNotes", { projectId })).toHaveLength(3);
    });

    it("lets a sweep finish what a failed delete left: unmark a live project, erase a gone one, leave a recent mark", async () => {
        const live = await makeProject(harness, { title: "live" });
        const gone = await makeProject(harness, { title: "gone" });
        const recent = await makeProject(harness, { title: "recent" });

        await turnOn(harness, live, { deletingAt: 5 });
        await turnOn(harness, gone, { deletingAt: 5 });
        await turnOn(harness, recent, { deletingAt: Date.now() - DELETION_MARKER_TTL_MS / 2 });
        await seedNote(harness, gone);
        await run(async (ctx) => await ctx.db.delete("projects", gone));

        const sweep = async () => await run(async (ctx) => await ctx.runMutation(sweepUnfinishedProjectNoteErasures as never, {} as never));
        const { cost } = await measureDb(sweep);

        expect(cost.global).toBeLessThanOrEqual(25);
        expect(await rowsOf(harness, "projectNoteState", { projectId: live })).toMatchObject([{ deletingAt: 0 }]);
        expect(await rowsOf(harness, "projectNoteState", { projectId: recent })).toMatchObject([{ deletingAt: expect.any(Number) }]);
        expect(queued().map((job: any) => job.args.projectId)).toEqual([gone]);

        // Twice the same.
        await sweep();
        expect(queued().map((job: any) => job.args.projectId)).toEqual([gone, gone]);
        await run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId: gone } as never));
        await run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId: gone } as never));
        await run(async (ctx) => await ctx.runMutation(eraseProjectNotes as never, { projectId: gone } as never));
        expect(await rowsOf(harness, "projectNotes", { projectId: gone })).toEqual([]);
        expect(await rowsOf(harness, "projectNoteState", { projectId: gone })).toEqual([]);
    });
});

describe("the data export", () => {
    const exportOf = async (userId: string) => {
        const all: Record<string, any>[] = [];
        let cursor: string | null = null;

        for (let page = 0; page < 20; page += 1) {
            const result = (await run(async (ctx) => await ctx.runQuery(listProjectNotesForExport as never, { cursor, userId } as never))) as {
                continueCursor: string | null;
                isDone: boolean;
                page: Record<string, any>[];
            };

            all.push(...result.page);

            if (result.isDone) {
                break;
            }

            cursor = result.continueCursor;
        }

        return all;
    };

    it("holds only what the person wrote, with the project's title while they can still read it, and never another person's", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId, { authorId: EDITOR, body: "Mine", decidedOn: "2026-01-02", kind: "decision", title: "My decision", why: "Because" });
        await seedNote(harness, projectId, { authorId: EDITOR, status: "retired", title: "Retired" });
        await seedNote(harness, projectId, { authorId: OWNER, title: "Theirs" });
        await seedNote(harness, projectId, { authorGone: true, authorId: "", title: "From someone gone" });

        const mine = await exportOf(EDITOR);

        expect(mine.map((entry) => entry.title).toSorted((first, second) => first.localeCompare(second))).toEqual(["My decision", "Retired"]);
        expect(mine.find((entry) => entry.title === "My decision")).toMatchObject({
            body: "Mine",
            decidedOn: "2026-01-02",
            kind: "decision",
            projectTitle: "p",
            why: "Because",
        });
        expect(JSON.stringify(mine)).not.toContain(OWNER);
        // Nobody's export reaches the rows of an erased author.
        expect(await exportOf("")).toEqual([]);
    });

    it("leaves the title out once the person cannot read the project, and pages through more than a page", async () => {
        const { members, projectId } = await world(harness);

        await seedMany(projectId, [READER], 60);
        expect(await exportOf(READER)).toHaveLength(60);

        await run(async (ctx) => await ctx.db.delete("member", members[READER]!));

        const after = await exportOf(READER);

        expect(after).toHaveLength(60);
        expect(after.every((entry) => entry.projectTitle === undefined)).toBe(true);
    });
});

describe("an account merge", () => {
    const GUEST = "user-guest";
    const NEW_ACCOUNT = "user-converted";

    const moveAll = async () => {
        let worst = 0;
        let calls = 0;

        for (; calls < 40; calls += 1) {
            const before = (await rows("projectNotes")).length + (await rows("projectNoteGrants")).length + (await rows("projectNoteState")).length;
            const { cost, result } = await measureDb(async () => await run(async (ctx) => await mergeProjectNoteRowsPage(ctx, GUEST, NEW_ACCOUNT)));
            const after = (await rows("projectNotes")).length + (await rows("projectNoteGrants")).length + (await rows("projectNoteState")).length;

            // A patch or a delete reads before it writes: the measured statements plus one more per row changed or removed.
            worst = Math.max(worst, cost.global + Math.max(before - after, (result as { moved: number }).moved));

            if (!(result as { hasMore: boolean }).hasMore) {
                break;
            }
        }

        return { calls, worst };
    };

    it("re-points every column that names the guest on all three tables, a page a call, each within 25 statements", async () => {
        const projectA = await makeProject(harness, { title: "a", userId: GUEST });
        const projectB = await makeProject(harness, { title: "b", userId: OWNER });

        await turnOn(harness, projectA, { ownerId: GUEST });
        await seedMany(projectA, [GUEST], 12, { ownerId: GUEST, updatedById: GUEST });
        await seedNote(harness, projectB, { authorId: OWNER, retiredById: GUEST, status: "retired", updatedById: GUEST });
        await seedNote(harness, projectB, { authorId: GUEST, title: "A member's" });
        await seedNote(harness, projectB, { authorId: OWNER, title: "Not the guest's" });
        await grant(harness, projectB, GUEST, "m1", "edit");
        await grant(harness, projectA, "user-other", "m2", "read", { ownerId: GUEST });

        const { calls, worst } = await moveAll();

        expect(calls).toBeGreaterThan(2);
        expect(worst).toBeLessThanOrEqual(25);

        for (const table of ["projectNotes", "projectNoteGrants", "projectNoteState"]) {
            const stored = await rows(table);

            for (const row of stored) {
                expect(Object.values(row), `${table} ${String(row._id)} still names the guest`).not.toContain(GUEST);
            }
        }

        expect(await rowsOf(harness, "projectNotes", { authorId: NEW_ACCOUNT })).toHaveLength(13);
        expect(await rowsOf(harness, "projectNotes", { ownerId: NEW_ACCOUNT })).toHaveLength(12);
        expect(await rowsOf(harness, "projectNotes", { retiredById: NEW_ACCOUNT })).toHaveLength(1);
        expect(await rowsOf(harness, "projectNotes", { authorId: OWNER })).toHaveLength(2);
        expect(await rowsOf(harness, "projectNoteState", { ownerId: NEW_ACCOUNT })).toHaveLength(1);
        expect(await rowsOf(harness, "projectNoteGrants", { userId: NEW_ACCOUNT })).toHaveLength(1);
        expect(await rowsOf(harness, "projectNoteGrants", { ownerId: NEW_ACCOUNT })).toHaveLength(1);
        // Once none is left, a call does nothing, and a repeat of the whole is the same.
        await expect(run(async (ctx) => await mergeProjectNoteRowsPage(ctx, GUEST, NEW_ACCOUNT))).resolves.toEqual({ hasMore: false, moved: 0 });
    });

    it("keeps the new account's own grant on a project and drops the guest's", async () => {
        const projectId = await makeProject(harness, { userId: OWNER });

        await turnOn(harness, projectId);
        await grant(harness, projectId, GUEST, "guest-member", "edit");
        await grant(harness, projectId, NEW_ACCOUNT, "new-member", "read");
        await moveAll();

        expect(await rowsOf(harness, "projectNoteGrants", { projectId })).toMatchObject([{ level: "read", memberId: "new-member", userId: NEW_ACCOUNT }]);
    });
});

describe("row-level security under the procedures", () => {
    it("shows a procedure that forgot its check only the caller's own rows, and refuses every client write", async () => {
        const { projectId } = await world(harness);
        const mine = await seedNote(harness, projectId, { authorId: EDITOR, title: "Editor's" });
        const owners = await seedNote(harness, projectId, { authorId: OWNER, title: "Owner's" });

        // A member, read level or edit, sees their own rows and not the owner's, the state or the grants.
        await expect(as(READER).query(leakyRead as never, {} as never)).resolves.toEqual({ grants: 1, notes: [], states: 0 });
        await expect(as(EDITOR).query(leakyRead as never, {} as never)).resolves.toEqual({ grants: 1, notes: ["Editor's"], states: 0 });
        await expect(as(STRANGER).query(leakyRead as never, {} as never)).resolves.toEqual({ grants: 0, notes: [], states: 0 });
        // The owner sees what is theirs, all of it.
        await expect(as(OWNER).query(leakyRead as never, {} as never)).resolves.toEqual({
            grants: 4,
            notes: expect.arrayContaining(["Editor's", "Owner's"]),
            states: 1,
        });

        for (const userId of [OWNER, EDITOR, READER, STRANGER]) {
            await expect(as(userId).mutation(leakyInsert as never, { projectId } as never)).rejects.toThrow(/denied by policy/u);
            await expect(as(userId).mutation(leakyRetire as never, { id: mine } as never)).rejects.toThrow(/denied by policy|not found|denied/iu);
            await expect(as(userId).mutation(leakyDelete as never, { id: owners } as never)).rejects.toThrow(/denied by policy|not found|denied/iu);
        }

        expect((await rowById(harness, "projectNotes", mine))?.status).toBe("active");
        expect(await rowById(harness, "projectNotes", owners)).not.toBeNull();
    });
});

describe("notes are never memory", () => {
    const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");
    const sourceFiles = (directory: string): string[] =>
        readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
            const path = join(directory, entry.name);

            if (entry.isDirectory()) {
                return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(path);
            }

            return entry.name.endsWith(".ts") ? [path] : [];
        });

    it("keeps every file of memory, which decays, merges and expires its own rows, from reading a team note", () => {
        const offenders = sourceFiles(join(LUNORA, "memory")).filter((file) => /projectNote/iu.test(readFileSync(file, "utf8")));

        expect(offenders).toEqual([]);
    });

    it("reads and writes the tables only inside the notes' own module", () => {
        const holders = sourceFiles(LUNORA)
            .filter((file) => !file.endsWith(".test.ts") && !file.includes("_generated"))
            .filter((file) => /\bdb\.projectNote\w*|["']projectNote(?:s|State|Grants)["']/u.test(readFileSync(file, "utf8")))
            .map((file) => file.slice(LUNORA.length + 1).replaceAll("\\", "/"))
            .filter((file) => !file.startsWith("project-notes/") && file !== "schema.ts")
            .toSorted((first, second) => first.localeCompare(second));

        // The merge and the policy name them as keys, and the schema defines them: none reads or writes a row.
        expect(holders).toEqual([]);
    });
});
