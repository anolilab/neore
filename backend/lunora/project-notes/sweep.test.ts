/**
 * What is cleaned up in a project's team notes without a person asking: after a membership changed, and once a day. And the one
 * way a memory becomes a note.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { cascadeDeleteUser } from "../auth/hooks";
import { runInShard } from "../lib/shard-context";
import schema from "../schema";
import { promoteMemoryToProjectNote, setMemberNoteLevel } from "./functions";
import { eraseProjectNotes } from "./gdpr";
import {
    deleteSuggestionsOfGoneMembers,
    PRUNE_PAGE,
    pruneProjectNoteGrants,
    REPLACEMENT_GRACE_MS,
    STALE_GRANT_KEEP_MS,
    SWEEP_NOTES_PAGE,
    sweepOwnProjectNotes,
    sweepProjectNotes,
} from "./sweep";
import {
    addMember,
    EDITOR,
    grant,
    HIDDEN,
    type Harness,
    insertRow,
    makeProject,
    ORG,
    OTHER_ORG,
    OWNER,
    PLAIN,
    READER,
    removeMember,
    rowById,
    rowsOf,
    seedNote,
    STRANGER,
    SUGGESTER,
    turnOn,
    world,
} from "./test-support";

const NOT_ALLOWED = /does not allow/u;
const NO_PROJECT = /Project not found/u;
const NO_MEMORY = /Memory not found/u;
const SECRET = /secret|credential|password/iu;
const TOO_LONG = /long|bytes|limit/iu;
// Built at run time: a literal in the shape of a token is refused by the advisor.
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;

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

let harness: Harness;

beforeAll(async () => {
    registerModule(registry, "project_notes_functions", await import("./functions"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId });
const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;
const call = async (job: unknown, args: Record<string, unknown>) => await run(async (ctx) => await ctx.runMutation(job as never, args as never));

const JOBS: Record<string, unknown> = {
    "project_notes_gdpr:eraseProjectNotes": eraseProjectNotes,
    "project_notes_sweep:pruneProjectNoteGrants": pruneProjectNoteGrants,
    "project_notes_sweep:sweepProjectNotes": sweepProjectNotes,
};

/** Runs `job`, then every job it (and they) scheduled, as the scheduler would. */
const drain = async (job: unknown, args: Record<string, unknown> = {}) => {
    const seen = harness.scheduler.list().length;

    await call(job, args);

    for (let index = seen; index < harness.scheduler.list().length; index += 1) {
        const next = harness.scheduler.list()[index]!;
        const handler = JOBS[String(next.functionPath)];

        expect(handler, String(next.functionPath)).toBeDefined();
        await call(handler, next.args as Record<string, unknown>);
        expect(index).toBeLessThan(200);
    }
};

const prune = async (organizationId = ORG) => await drain(pruneProjectNoteGrants, { organizationId });
const sweep = async () => await drain(sweepProjectNotes);

/** Every row of the three tables, by what a clean-up may change about it. */
const snapshot = async () => {
    const notes = await rowsOf(harness, "projectNotes");
    const grants = await rowsOf(harness, "projectNoteGrants");
    const states = await rowsOf(harness, "projectNoteState");

    return {
        grants: grants.map((row) => `${String(row.userId)}:${String(row.level)}`).toSorted((a, b) => a.localeCompare(b)),
        notes: notes.map((row) => `${String(row.title)}:${String(row.status)}`).toSorted((a, b) => a.localeCompare(b)),
        states: states.length,
    };
};

const suggestion = async (projectId: string, authorId: string, fields: Record<string, unknown> = {}) =>
    await seedNote(harness, projectId, { authorId, status: "suggested", title: `by ${authorId}`, ...fields });

describe("after a membership changed", () => {
    it("removes a gone member's grant and waiting suggestions, keeps what was accepted and everyone else's, and runs twice", async () => {
        const { members, projectId } = await world(harness);

        await seedNote(harness, projectId, { authorId: EDITOR, title: "accepted" });
        await suggestion(projectId, EDITOR);
        await suggestion(projectId, SUGGESTER);
        await suggestion(projectId, OWNER);
        await removeMember(harness, members[EDITOR]!);
        await prune();

        const after = await snapshot();

        expect(after.grants).toStrictEqual([`${HIDDEN}:hidden`, `${READER}:read`, `${SUGGESTER}:suggest`]);
        expect(after.notes).toStrictEqual(["accepted:active", `by ${OWNER}:suggested`, `by ${SUGGESTER}:suggested`]);

        await prune();

        await expect(snapshot()).resolves.toStrictEqual(after);
    });

    it("removes the grant of a member who left and came back, and keeps their new suggestions", async () => {
        const { members, projectId } = await world(harness);

        await suggestion(projectId, EDITOR);
        await removeMember(harness, members[EDITOR]!);
        await addMember(harness, EDITOR);
        await prune();

        await expect(rowsOf(harness, "projectNoteGrants", { userId: EDITOR })).resolves.toHaveLength(0);
        await expect(rowsOf(harness, "projectNotes", { authorId: EDITOR })).resolves.toHaveLength(1);
    });

    it("reaches every page", async () => {
        const { projectId } = await world(harness);
        const gone = Array.from({ length: PRUNE_PAGE * 2 + 3 }, (_, index) => `left-${String(index)}`);

        for (const userId of gone) {
            const memberId = await addMember(harness, userId);

            await grant(harness, projectId, userId, memberId, "edit");
            await suggestion(projectId, userId);
            await removeMember(harness, memberId);
        }

        await prune();

        await expect(rowsOf(harness, "projectNoteGrants", { projectId })).resolves.toHaveLength(4);
        await expect(rowsOf(harness, "projectNotes", { projectId })).resolves.toHaveLength(0);
    });

    it("is scheduled by the transaction that deletes an account's memberships", async () => {
        await run(async (ctx) => {
            const userId = await ctx.db.insert("user", {
                createdAt: 0,
                email: "gone@example.com",
                emailVerified: false,
                isAnonymous: false,
                name: "G",
                updatedAt: 0,
            });

            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId });
            await ctx.runMutation(cascadeDeleteUser, { userId });
        });

        const queued = harness.scheduler.list().filter((job: any) => job.functionPath === "project_notes_sweep:pruneProjectNoteGrants");

        expect(queued).toMatchObject([{ args: { organizationId: ORG } }]);
    });

    it("keeps a suggestion that was accepted after the page was read", async () => {
        const { projectId } = await world(harness);
        const id = await suggestion(projectId, "never-a-member");
        const read = await rowById(harness, "projectNotes", id);

        await run(async (ctx) => {
            await ctx.db.patch("projectNotes", id, { status: "active", updatedAt: 2 });
            await deleteSuggestionsOfGoneMembers(ctx, ORG, [read as never]);
        });

        await expect(rowById(harness, "projectNotes", id)).resolves.toMatchObject({ status: "active" });
    });

    it("keeps the suggestions of a project that moved until its rows name the new organization", async () => {
        const { members, projectId } = await world(harness);

        await suggestion(projectId, EDITOR);
        await run(async (ctx) => await ctx.db.patch("projects", projectId, { organizationId: OTHER_ORG }));
        await removeMember(harness, members[EDITOR]!);
        await prune();
        await sweep();

        await expect(rowsOf(harness, "projectNotes", { authorId: EDITOR })).resolves.toHaveLength(1);
    });

    it("gives a member who came back a new grant row, so a delete of the old one cannot take the level with it", async () => {
        const { members, projectId } = await world(harness);
        const [stale] = await rowsOf(harness, "projectNoteGrants", { userId: EDITOR });

        await removeMember(harness, members[EDITOR]!);
        await addMember(harness, EDITOR);
        await as(OWNER).mutation(setMemberNoteLevel as never, { level: "hidden", projectId, userId: EDITOR } as never);

        const set = await rowsOf(harness, "projectNoteGrants", { userId: EDITOR });

        expect(set).toMatchObject([{ level: "hidden" }]);
        expect(set[0]!._id).not.toBe(stale!._id);
    });

    it("touches only the organization it was queued for", async () => {
        const { members, projectId } = await world(harness);

        await suggestion(projectId, EDITOR);
        await removeMember(harness, members[EDITOR]!);
        await prune(OTHER_ORG);

        await expect(rowsOf(harness, "projectNoteGrants", { userId: EDITOR })).resolves.toHaveLength(1);
        await expect(rowsOf(harness, "projectNotes", { authorId: EDITOR })).resolves.toHaveLength(1);
    });
});

describe("the daily sweep", () => {
    const old = () => Date.now() - REPLACEMENT_GRACE_MS - 1000;

    it("erases what a project that is gone left behind", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId);
        await run(async (ctx) => await ctx.db.delete("projects", projectId));
        await sweep();

        await expect(snapshot()).resolves.toStrictEqual({ grants: [], notes: [], states: 0 });
    });

    it("finishes a replacement whose second write failed, naming nobody", async () => {
        const { projectId } = await world(harness);
        const replaced = await seedNote(harness, projectId, { authorId: EDITOR, title: "old" });

        await seedNote(harness, projectId, { replacedVersion: 1, supersedesId: replaced, title: "new", updatedAt: old() });
        await sweep();

        await expect(rowById(harness, "projectNotes", replaced)).resolves.toMatchObject({
            retiredById: "",
            retiredReason: "superseded",
            status: "retired",
            updatedById: "",
        });

        const after = await snapshot();

        await sweep();

        await expect(snapshot()).resolves.toStrictEqual(after);
    });

    it("leaves a replacement that is still being written, or that was itself retired, alone", async () => {
        const { projectId } = await world(harness);
        const beingReplaced = await seedNote(harness, projectId, { title: "being replaced" });
        const restored = await seedNote(harness, projectId, { title: "in force again" });
        const edited = await seedNote(harness, projectId, { title: "edited since", updatedAt: 2 });

        await seedNote(harness, projectId, { replacedVersion: 1, supersedesId: beingReplaced, title: "just written", updatedAt: Date.now() });
        await seedNote(harness, projectId, { replacedVersion: 1, status: "retired", supersedesId: restored, title: "withdrawn", updatedAt: old() });
        await seedNote(harness, projectId, { replacedVersion: 1, supersedesId: edited, title: "older than the edit", updatedAt: old() });
        await sweep();

        await expect(rowById(harness, "projectNotes", beingReplaced)).resolves.toMatchObject({ status: "active" });
        await expect(rowById(harness, "projectNotes", restored)).resolves.toMatchObject({ status: "active" });
        await expect(rowById(harness, "projectNotes", edited)).resolves.toMatchObject({ status: "active" });
    });

    it("removes a gone member's grant and suggestion", async () => {
        const { members, projectId } = await world(harness);

        await suggestion(projectId, EDITOR);
        await suggestion(projectId, PLAIN);
        await removeMember(harness, members[EDITOR]!);
        await sweep();

        const after = await snapshot();

        expect(after.grants).toStrictEqual([`${HIDDEN}:hidden`, `${READER}:read`, `${SUGGESTER}:suggest`]);
        expect(after.notes).toStrictEqual([`by ${PLAIN}:suggested`]);
        expect(after.states).toBe(1);
    });

    /** Moves the project to the other organization, `ago` before now. */
    const move = async (projectId: string, ago: number) =>
        await run(async (ctx) => await ctx.db.patch("projects", projectId, { organizationChangedAt: Date.now() - ago, organizationId: OTHER_ORG }));

    it("keeps the levels of an organization the project left, for a while, so a move back finds them", async () => {
        const { projectId } = await world(harness);
        const before = await snapshot();

        await move(projectId, STALE_GRANT_KEEP_MS - 60_000);
        await sweep();

        await expect(snapshot()).resolves.toStrictEqual(before);
    });

    it("drops those levels once the project has been gone long enough, and nothing else", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId, { title: "kept" });
        await move(projectId, STALE_GRANT_KEEP_MS + 60_000);
        await sweep();

        const after = await snapshot();

        expect(after).toStrictEqual({ grants: [], notes: ["kept:active"], states: 1 });

        await sweep();

        await expect(snapshot()).resolves.toStrictEqual(after);
    });

    it("counts from when a level was set where the move was never stamped", async () => {
        const { projectId } = await world(harness);

        // `world` sets every level at time 1.
        await run(async (ctx) => await ctx.db.patch("projects", projectId, { organizationId: OTHER_ORG }));
        await sweep();

        await expect(rowsOf(harness, "projectNoteGrants", { projectId })).resolves.toHaveLength(0);
    });

    it("reaches every page of every table", async () => {
        const { projectId } = await world(harness);

        for (let index = 0; index < SWEEP_NOTES_PAGE * 2 + 1; index += 1) {
            await suggestion(projectId, `never-a-member-${String(index)}`);
        }

        for (let index = 0; index < 25; index += 1) {
            await grant(harness, projectId, `never-${String(index)}`, "no-such-member", "edit");
        }

        await sweep();

        await expect(rowsOf(harness, "projectNotes", { projectId })).resolves.toHaveLength(0);
        await expect(rowsOf(harness, "projectNoteGrants", { projectId })).resolves.toHaveLength(4);
    });

    it("keeps a page of the worst notes within 25 `.global()` statements", async () => {
        await world(harness);

        for (let index = 0; index < SWEEP_NOTES_PAGE; index += 1) {
            const organizationId = `org-gone-${String(index)}`;
            const other = await makeProject(harness, { organizationId });

            await suggestion(other, "never-a-member", { organizationId });
        }

        const { cost } = await measureDb(async () => await call(sweepProjectNotes, {}));

        // The deployment counts a claim three times (the delete's second statement is measured here): up to two more a row than the statements seen here.
        expect(cost.global + SWEEP_NOTES_PAGE * 2).toBeLessThanOrEqual(25);
    });
});

describe("an owner's own sweep, from shard housekeeping", () => {
    const ownSweep = async (userId: string) => await runInShard(userId, async () => await drain(sweepOwnProjectNotes));
    const queued = () => harness.scheduler.list().filter((job: any) => job.functionPath === "project_notes_sweep:sweepProjectNotes");

    it("repairs the rows of the owner's projects and nobody else's, once a day", async () => {
        const { members, projectId } = await world(harness);
        const other = await makeProject(harness, { userId: STRANGER });

        await turnOn(harness, other, { ownerId: STRANGER });
        await seedNote(harness, other, { authorId: "never-a-member", ownerId: STRANGER, status: "suggested", title: "theirs" });
        await suggestion(projectId, EDITOR);
        await removeMember(harness, members[EDITOR]!);
        await ownSweep(OWNER);

        await expect(rowsOf(harness, "projectNotes", { ownerId: OWNER })).resolves.toHaveLength(0);
        await expect(rowsOf(harness, "projectNotes", { ownerId: STRANGER })).resolves.toHaveLength(1);
        await expect(rowsOf(harness, "projectNoteGrants", { userId: EDITOR })).resolves.toHaveLength(0);

        const walked = queued().length;

        await ownSweep(OWNER);

        expect(queued()).toHaveLength(walked);
    });

    it("walks nothing for a user with no team notes, and nothing off a user shard", async () => {
        await world(harness);
        await ownSweep(PLAIN);
        await drain(sweepOwnProjectNotes);

        expect(queued()).toHaveLength(0);
    });
});

describe("a memory turned into a note", () => {
    const remember = async (userId: string, fields: Record<string, unknown> = {}) =>
        await insertRow(harness, "memories", { createdAt: 1, memory: "We deploy on Tuesdays.", type: "context", userId, ...fields });
    const promote = async (userId: string, projectId: string, memoryId: string, title = "Deploys") =>
        (await as(userId).mutation(promoteMemoryToProjectNote as never, { memoryId, projectId, title } as never)) as { id: string; status: string };

    it("is active from the owner or an editor, and a suggestion from a member who may suggest", async () => {
        const { projectId } = await world(harness);
        const mine = await promote(EDITOR, projectId, await remember(EDITOR));
        const theirs = await promote(SUGGESTER, projectId, await remember(SUGGESTER), "Release day");

        expect([mine.status, theirs.status]).toStrictEqual(["active", "suggested"]);
        await expect(rowById(harness, "projectNotes", mine.id)).resolves.toMatchObject({
            authorId: EDITOR,
            body: "We deploy on Tuesdays.",
            kind: "note",
            othersWrote: false,
            status: "active",
            title: "Deploys",
        });
        await expect(rowById(harness, "projectNotes", theirs.id)).resolves.toMatchObject({ status: "suggested" });
    });

    it("is refused to a reader, and answers a hidden member and a stranger as if there were no project", async () => {
        const { projectId } = await world(harness);

        await expect(promote(READER, projectId, await remember(READER))).rejects.toThrow(NOT_ALLOWED);
        await expect(promote(HIDDEN, projectId, await remember(HIDDEN))).rejects.toThrow(NO_PROJECT);
        await expect(promote(STRANGER, projectId, await remember(STRANGER))).rejects.toThrow(NO_PROJECT);
        await expect(rowsOf(harness, "projectNotes")).resolves.toHaveLength(0);
    });

    it("takes only a current memory of the caller's own", async () => {
        const { projectId } = await world(harness);
        const someoneElses = await remember(OWNER);
        const replaced = await remember(EDITOR, { supersededBy: "newer" });

        await expect(promote(EDITOR, projectId, someoneElses)).rejects.toThrow(NO_MEMORY);
        await expect(promote(EDITOR, projectId, replaced)).rejects.toThrow(NO_MEMORY);
        await expect(rowsOf(harness, "projectNotes")).resolves.toHaveLength(0);
    });

    it("leaves behind a bot's memory, one past its end date and one learned in a chat that is locked now", async () => {
        const { projectId } = await world(harness);
        const botId = await insertRow(harness, "bots", { createdAt: 1, instructions: "x", name: "B", updatedAt: 1, userId: EDITOR });
        const threadId = await insertRow(harness, "threads", { lastActivityAt: 1, lockedAt: 1, status: "active", userId: EDITOR });

        for (const fields of [{ botId }, { validUntil: "2020-01-01" }, { threadId }]) {
            await expect(promote(EDITOR, projectId, await remember(EDITOR, fields))).rejects.toThrow(NO_MEMORY);
        }

        await expect(rowsOf(harness, "projectNotes")).resolves.toHaveLength(0);
    });

    it("runs the text checks of a typed note", async () => {
        const { projectId } = await world(harness);
        const secret = await remember(EDITOR, { memory: `The token is ${TOKEN}` });
        const long = await remember(EDITOR, { memory: "a".repeat(5000) });

        await expect(promote(EDITOR, projectId, secret)).rejects.toThrow(SECRET);
        await expect(promote(EDITOR, projectId, long)).rejects.toThrow(TOO_LONG);
        await expect(rowsOf(harness, "projectNotes")).resolves.toHaveLength(0);
    });
});
