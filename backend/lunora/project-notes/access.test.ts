/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * Who may see and change a project's team notes: the access matrix, one row of it per person, asked through the procedures.
 *
 * Run with `NOTES_STUB_ACCESS=1` the access check is replaced by one that gives everyone `edit`: the tests that pin the check
 * must fail then (the PR records it).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import {
    addMember,
    EDITOR,
    grant,
    HIDDEN,
    type Harness,
    makeProject,
    OTHER_ORG,
    OUTSIDER,
    OWNER,
    PLAIN,
    READER,
    removeMember,
    rowById,
    seedNote,
    STRANGER,
    SUGGESTER,
    turnOn,
    world,
} from "./test-support";
import {
    createProjectDecision,
    createProjectNote,
    listMemberNoteLevels,
    listProjectNotes,
    retireProjectNote,
    setMemberNoteLevel,
    setTeamNotesEnabled,
    updateProjectNote,
} from "./functions";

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

// With NOTES_STUB_ACCESS set, everyone who can read the project is an editor: the check removed.
vi.mock("./access", async (importOriginal) => {
    const original = await importOriginal<typeof import("./access")>();

    return {
        ...original,
        noteAccessOf: vi.fn(async (context: any, projectId: any, userId: string) => {
            const real = await original.noteAccessOf(context, projectId, userId);

            if (process.env.NOTES_STUB_ACCESS !== "1") {
                return real;
            }

            const project = await context.db.projects.findFirst({ where: { _id: projectId } });

            return project === null ? null : { level: "edit", manage: false, project, serving: true, state: real?.state ?? null };
        }),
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
const list = async (userId: string, projectId: string) => await as(userId).query(listProjectNotes as never, { projectId } as never);
const create = async (userId: string, projectId: string, title = "Use pnpm") =>
    await as(userId).mutation(createProjectNote as never, { body: "Not npm.", projectId, title } as never);

describe("who sees a project's team notes", () => {
    it("shows each level its view, and the owner the switch with the notes", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId);

        await expect(list(OWNER, projectId)).resolves.toMatchObject({
            level: "edit",
            manage: true,
            notes: [{ title: "Package manager" }],
            settings: { defaultLevel: "read", enabled: true },
        });
        await expect(list(EDITOR, projectId)).resolves.toMatchObject({ level: "edit", manage: false, notes: [{ title: "Package manager" }] });
        await expect(list(SUGGESTER, projectId)).resolves.toMatchObject({ level: "suggest", manage: false });
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "read", manage: false });
        // No grant: the default the owner set when turning the notes on.
        await expect(list(PLAIN, projectId)).resolves.toMatchObject({ level: "read", manage: false });
        // A member never learns the switch or the default.
        expect(await list(READER, projectId)).not.toHaveProperty("settings");
    });

    it("answers a hidden member, a stranger and another organization's member exactly as a project with no notes", async () => {
        const { projectId } = await world(harness);

        await seedNote(harness, projectId);

        const missing = await makeProject(harness, { userId: STRANGER });

        await expect(list(HIDDEN, projectId)).resolves.toBeNull();
        await expect(list(STRANGER, projectId)).resolves.toBeNull();
        await expect(list(OUTSIDER, projectId)).resolves.toBeNull();
        await expect(list(HIDDEN, missing)).resolves.toBeNull();
        // The same refusal, word for word, to a hidden member and to a stranger.
        const hidden = await create(HIDDEN, projectId).catch((error: unknown) => error);
        const stranger = await create(STRANGER, projectId).catch((error: unknown) => error);

        expect(hidden).toMatchObject({ code: "NOT_FOUND" });
        expect({ code: (hidden as any).code, message: (hidden as any).message }).toEqual({ code: (stranger as any).code, message: (stranger as any).message });
    });

    it("lets the owner open the notes with the switch off, and shows a member nothing", async () => {
        const projectId = await makeProject(harness);
        const state = await turnOn(harness, projectId, { enabled: false });

        await addMember(harness, READER);
        await seedNote(harness, projectId);

        await expect(list(OWNER, projectId)).resolves.toMatchObject({ manage: true, notes: [{ title: "Package manager" }], settings: { enabled: false } });
        await expect(list(READER, projectId)).resolves.toBeNull();
        expect(state).toBeTruthy();
    });

    it("shows a member nothing before the owner ever used the notes", async () => {
        const projectId = await makeProject(harness);

        await addMember(harness, READER);

        await expect(list(READER, projectId)).resolves.toBeNull();
        await expect(list(OWNER, projectId)).resolves.toMatchObject({ manage: true, notes: [], settings: { defaultLevel: "read", enabled: false } });
    });

    it("serves nobody a project being deleted, one that moved organization, or one with no owner", async () => {
        const { projectId, stateId } = await world(harness);

        await seedNote(harness, projectId);
        await harness.run((async (ctx: any) => await ctx.db.patch("projectNoteState", stateId, { deletingAt: 5 })) as never);
        await expect(list(READER, projectId)).resolves.toBeNull();
        await harness.run((async (ctx: any) => await ctx.db.patch("projectNoteState", stateId, { deletingAt: 0 })) as never);
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "read" });

        await harness.run((async (ctx: any) => await ctx.db.patch("projects", projectId, { organizationId: OTHER_ORG })) as never);
        await addMember(harness, READER, OTHER_ORG);
        await expect(list(READER, projectId)).resolves.toBeNull();
        await harness.run((async (ctx: any) => await ctx.db.patch("projects", projectId, { organizationId: "org-1" })) as never);

        const orphan = await makeProject(harness, { userId: undefined });

        await turnOn(harness, orphan, { ownerId: "" });
        await addMember(harness, READER);
        await expect(list(READER, orphan)).resolves.toBeNull();
    });

    it("ends a removed member's access on the very next call, and does not give a re-added member their old level back", async () => {
        const { members, projectId } = await world(harness);

        await seedNote(harness, projectId);
        await expect(list(EDITOR, projectId)).resolves.toMatchObject({ level: "edit" });
        await expect(create(EDITOR, projectId)).resolves.toHaveProperty("id");

        await removeMember(harness, members[EDITOR]!);

        // The member row, not a cache or a grant, decides.
        await expect(list(EDITOR, projectId)).resolves.toBeNull();
        await expect(create(EDITOR, projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });

        // Added again: a new member row, so the old grant to the old row does not apply.
        await addMember(harness, EDITOR);
        await expect(list(EDITOR, projectId)).resolves.toMatchObject({ level: "read" });
        await expect(create(EDITOR, projectId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("ignores a grant written for another organization", async () => {
        const { members, projectId } = await world(harness);

        await harness.run((async (ctx: any) => {
            const row = await ctx.db.projectNoteGrants.findFirst({ where: { projectId, userId: READER } });

            await ctx.db.patch("projectNoteGrants", row._id, { level: "edit", organizationId: OTHER_ORG });
        }) as never);

        expect(members[READER]).toBeTruthy();
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "read" });
    });

    it("gives no access through an organization role, and never reads another project's grant", async () => {
        const { projectId } = await world(harness);
        const second = await makeProject(harness, { title: "second" });

        await turnOn(harness, second);
        await harness.run(
            (async (ctx: any) => await ctx.db.patch("member", (await ctx.db.member.findFirst({ where: { userId: HIDDEN } }))._id, { role: "owner" })) as never,
        );

        // A hidden grant on the first project stays hidden on it whatever the organization role, and the grant is not read for the second.
        await expect(list(HIDDEN, projectId)).resolves.toBeNull();
        await expect(list(HIDDEN, second)).resolves.toMatchObject({ level: "read" });
    });
});

describe("who may write, by level", () => {
    it("lets the owner and an edit member create, and refuses the rest in the words of what they can see", async () => {
        const { projectId } = await world(harness);

        await expect(create(OWNER, projectId)).resolves.toHaveProperty("id");
        await expect(create(EDITOR, projectId)).resolves.toHaveProperty("id");
        await expect(create(SUGGESTER, projectId)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(create(READER, projectId)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(create(HIDDEN, projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(create(STRANGER, projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(create(OUTSIDER, projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("lets an edit member change only their own note; the owner changes any", async () => {
        const { projectId } = await world(harness);
        const mine = await seedNote(harness, projectId, { authorId: EDITOR, title: "Mine" });
        const theirs = await seedNote(harness, projectId, { authorId: OWNER, title: "Theirs" });
        const edit = async (userId: string, noteId: string) =>
            await as(userId).mutation(updateProjectNote as never, { body: "New body", noteId, projectId, title: "Retitled" } as never);

        await expect(edit(EDITOR, mine)).resolves.toEqual({ success: true });
        await expect(edit(EDITOR, theirs)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(edit(OWNER, mine)).resolves.toEqual({ success: true });
        await expect(edit(READER, mine)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(edit(HIDDEN, mine)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await rowById(harness, "projectNotes", mine))?.updatedById).toBe(OWNER);
        expect((await rowById(harness, "projectNotes", theirs))?.title).toBe("Theirs");
    });

    it("never changes a decision, and ends one by retiring it", async () => {
        const { projectId } = await world(harness);
        const decision = await seedNote(harness, projectId, { decidedOn: "2026-01-02", kind: "decision", why: "Because" });

        await expect(as(OWNER).mutation(updateProjectNote as never, { body: "x", noteId: decision, projectId, title: "y" } as never)).rejects.toMatchObject({
            data: { code: "PROJECT_NOTE_DECISION_IMMUTABLE" },
        });
        await expect(as(OWNER).mutation(retireProjectNote as never, { noteId: decision, projectId } as never)).resolves.toEqual({ success: true });
        expect(await rowById(harness, "projectNotes", decision)).toMatchObject({ retiredById: OWNER, retiredReason: "author", status: "retired" });
    });

    it("lets an author retire their own note at any level that still reaches the project, and nobody else's but the owner's", async () => {
        const { projectId } = await world(harness);
        const hiddenOwn = await seedNote(harness, projectId, { authorId: HIDDEN });
        const readerOwn = await seedNote(harness, projectId, { authorId: READER });
        const ownersNote = await seedNote(harness, projectId, { authorId: OWNER });
        const retire = async (userId: string, noteId: string) => await as(userId).mutation(retireProjectNote as never, { noteId, projectId } as never);

        // A hidden member cannot see the notes, but can pull the text that names them.
        await expect(retire(HIDDEN, hiddenOwn)).resolves.toEqual({ success: true });
        await expect(retire(READER, readerOwn)).resolves.toEqual({ success: true });
        await expect(retire(READER, ownersNote)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(retire(EDITOR, ownersNote)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(retire(HIDDEN, ownersNote)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(retire(STRANGER, ownersNote)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(retire(OWNER, ownersNote)).resolves.toEqual({ success: true });
        expect(await rowById(harness, "projectNotes", ownersNote)).toMatchObject({ retiredReason: "author" });
    });

    it("refuses a removed author's retire, and a note of another project, by whichever id", async () => {
        const { members, projectId } = await world(harness);
        const other = await makeProject(harness, { title: "other" });

        await turnOn(harness, other);

        const own = await seedNote(harness, projectId, { authorId: EDITOR });
        const foreign = await seedNote(harness, other, { authorId: OWNER });

        await expect(as(OWNER).mutation(retireProjectNote as never, { noteId: foreign, projectId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(OWNER).mutation(updateProjectNote as never, { body: "b", noteId: foreign, projectId, title: "t" } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        expect((await rowById(harness, "projectNotes", foreign))?.status).toBe("active");

        await removeMember(harness, members[EDITOR]!);
        await expect(as(EDITOR).mutation(retireProjectNote as never, { noteId: own, projectId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await rowById(harness, "projectNotes", own))?.status).toBe("active");
    });

    it("lets only the owner set the switch, the default and a member's level", async () => {
        const { members, projectId } = await world(harness);
        const setLevel = async (userId: string, target: string, level?: string) =>
            await as(userId).mutation(setMemberNoteLevel as never, { projectId, userId: target, ...(level !== undefined && { level }) } as never);
        const toggle = async (userId: string, enabled: boolean) => await as(userId).mutation(setTeamNotesEnabled as never, { enabled, projectId } as never);

        await expect(toggle(EDITOR, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(toggle(STRANGER, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(setLevel(EDITOR, READER, "edit")).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(setLevel(EDITOR, EDITOR, "edit")).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(EDITOR).query(listMemberNoteLevels as never, { projectId } as never)).resolves.toBeNull();
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "read" });

        await expect(setLevel(OWNER, READER, "edit")).resolves.toEqual({ level: "edit" });
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "edit" });
        await expect(setLevel(OWNER, READER)).resolves.toEqual({ level: null });
        await expect(list(READER, projectId)).resolves.toMatchObject({ level: "read" });
        // The owner's own level is not settable, and the target must be a current member of this organization.
        await expect(setLevel(OWNER, OWNER, "read")).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(setLevel(OWNER, OUTSIDER, "edit")).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(setLevel(OWNER, STRANGER, "edit")).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(toggle(OWNER, false)).resolves.toEqual({ defaultLevel: "read", enabled: false });
        await expect(list(READER, projectId)).resolves.toBeNull();
        expect(members[READER]).toBeTruthy();
        await expect(as(OWNER).query(listMemberNoteLevels as never, { projectId } as never)).resolves.toMatchObject({ enabled: false });
    });

    it("keeps an edit member to their own decision when replacing one, and lets the owner replace any", async () => {
        const { projectId } = await world(harness);
        const owners = await seedNote(harness, projectId, { authorId: OWNER, decidedOn: "2026-01-01", kind: "decision", why: "w" });
        const editors = await seedNote(harness, projectId, { authorId: EDITOR, decidedOn: "2026-01-01", kind: "decision", why: "w" });
        const replace = async (userId: string, supersedesId: string) =>
            await as(userId).mutation(createProjectDecision as never, { body: "New", projectId, supersedesId, title: "Newer", why: "Because" } as never);

        await expect(replace(EDITOR, owners)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(replace(EDITOR, editors)).resolves.toHaveProperty("id");
        await expect(replace(OWNER, owners)).resolves.toHaveProperty("id");
        expect(await rowById(harness, "projectNotes", owners)).toMatchObject({ retiredReason: "superseded", status: "retired" });
        expect(await rowById(harness, "projectNotes", editors)).toMatchObject({ retiredReason: "superseded", status: "retired" });
    });

    it("never lets a member of another organization, or a stranger, reach the project's grants or a note's id", async () => {
        const { projectId } = await world(harness);
        const note = await seedNote(harness, projectId);

        for (const userId of [OUTSIDER, STRANGER]) {
            await expect(as(userId).mutation(retireProjectNote as never, { noteId: note, projectId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
            await expect(as(userId).query(listMemberNoteLevels as never, { projectId } as never)).resolves.toBeNull();
        }

        await grant(harness, projectId, STRANGER, "m", "edit", { memberId: "not-a-member" });
        await expect(list(STRANGER, projectId)).resolves.toBeNull();
    });
});
