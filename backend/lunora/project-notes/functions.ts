/**
 * The procedures of a project's team notes. Every one decides the caller's level through `noteAccessOf` (`access.ts`) on the
 * primary, in the transaction that writes, and answers a project the caller cannot open, and one whose notes are hidden from them,
 * the same way: as if it had none.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { throwForbidden } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { readableByKey } from "../memory/key-reads";
import { type NoteAccess, mayOpenNotes, noteAccessOf } from "./access";
import { setMemberLevel } from "./grants";
import { levelAtLeast, MAX_ACTIVE_NOTES, MAX_SUGGESTED_NOTES, NOTE_BODY_MAX_BYTES, NOTE_TITLE_MAX_BYTES, NOTE_WHY_MAX_BYTES, NOTES_LIST_LIMIT } from "./limits";
import { createNoteRow, mayChangeNote, type NoteRow, retireNoteRow, seesAllSuggestions, updateNoteRow } from "./notes";
import { setNotesEnabled } from "./state";
import { acceptSuggestionRow, rejectSuggestionRow, suggestNoteRow } from "./suggestions";
import { checkNoteTextLogged, withoutHiddenCharacters } from "./text";

const vLevel = v.union(v.literal("hidden"), v.literal("read"), v.literal("suggest"), v.literal("edit"));

const vNoteView = v.object({
    authorLabel: v.union(v.literal("former"), v.literal("owner"), v.literal("teammate"), v.literal("you")),
    body: v.string(),
    canAccept: v.boolean(),
    canChange: v.boolean(),
    canRetire: v.boolean(),
    createdAt: v.number(),
    decidedOn: v.optional(v.string()),
    id: v.string(),
    kind: v.union(v.literal("decision"), v.literal("note")),
    standing: v.optional(v.boolean()),
    status: v.union(v.literal("active"), v.literal("suggested")),
    superseded: v.boolean(),
    supersedesId: v.optional(v.string()),
    title: v.string(),
    updatedAt: v.number(),
    why: v.optional(v.string()),
});

const notFound = () => new LunoraError("NOT_FOUND", "Project not found");

/** The access of the caller to a project whose notes they may open, or the answer of a project with none. */
const openNotes = async (
    context: Parameters<typeof noteAccessOf>[0] & { user: { impersonatedBy?: unknown } },
    projectId: Id<"projects">,
    userId: string,
): Promise<NoteAccess> => {
    const access = await noteAccessOf(context, projectId, userId);

    if (!mayOpenNotes(access)) {
        throw notFound();
    }

    return { ...access, byImpersonator: Boolean(context.user.impersonatedBy) };
};

/** The owner, decided again in the writing mutation as `updateProject` does: anyone else gets the answer of a missing project. */
const owningAccess = async (context: Parameters<typeof noteAccessOf>[0], projectId: Id<"projects">, userId: string): Promise<NoteAccess> => {
    const access = await noteAccessOf(context, projectId, userId);

    if (access === null || !access.manage) {
        throw notFound();
    }

    return access;
};

/** A level that may suggest: `suggest` or above, or the owner. The member sees the notes, so a refusal says so. */
const requireSuggester = (access: NoteAccess): void => {
    if (!access.manage && !levelAtLeast(access.level, "suggest")) {
        throwForbidden("Your level does not allow writing team notes");
    }
};

/** A level that may create notes: `edit` or the owner. The member sees the notes, so a refusal says so. */
const requireWriter = (access: NoteAccess): void => {
    if (!access.manage && !levelAtLeast(access.level, "edit")) {
        throwForbidden("Your level does not allow writing team notes");
    }
};

const authorLabelOf = (row: Pick<NoteRow, "authorGone" | "authorId">, access: NoteAccess, userId: string) => {
    if (row.authorGone === true || !row.authorId) {
        return "former" as const;
    }

    if (row.authorId === userId) {
        return "you" as const;
    }

    return row.authorId === access.project.userId ? ("owner" as const) : ("teammate" as const);
};

/** What the caller may do with `row`, as the writes will decide it again. `replaced` is the active row a suggestion would replace. */
const rightsOn = (row: NoteRow, access: NoteAccess, userId: string, active: ReadonlyMap<string, NoteRow>, replacedIds: ReadonlySet<string>) => {
    const own = row.authorId === userId;

    if (row.status === "suggested") {
        const replaced = row.supersedesId === undefined ? undefined : active.get(row.supersedesId);
        // The row it was meant to replace was retired or already replaced: no one can accept it any more.
        const targetGone = row.supersedesId !== undefined && (replaced === undefined || replacedIds.has(row.supersedesId));
        // Their own change to another person's row needs someone else to accept it; the owner accepts anything.
        const needsAnother = own && replaced !== undefined && replaced.authorId !== userId;

        return {
            canAccept: !targetGone && (access.manage || (seesAllSuggestions(access) && !needsAnother)),
            canChange: own && (access.manage || levelAtLeast(access.level, "suggest")),
            canRetire: access.manage || own,
        };
    }

    return { canAccept: false, canChange: row.kind === "note" && mayChangeNote(access, userId, row), canRetire: access.manage || own };
};

const viewOf = (row: NoteRow, access: NoteAccess, userId: string, active: ReadonlyMap<string, NoteRow>, replacedIds: ReadonlySet<string>) => {
    const why = row.why === undefined ? undefined : withoutHiddenCharacters(row.why);

    return {
        ...rightsOn(row, access, userId, active, replacedIds),
        authorLabel: authorLabelOf(row, access, userId),
        body: withoutHiddenCharacters(row.body),
        createdAt: row.createdAt,
        id: row._id as string,
        kind: row.kind,
        status: row.status === "suggested" ? ("suggested" as const) : ("active" as const),
        // A row an ACTIVE newer one names is replaced, whether or not the second write that retires it landed.
        superseded: replacedIds.has(row._id),
        title: withoutHiddenCharacters(row.title),
        updatedAt: row.updatedAt,
        ...(row.decidedOn !== undefined && { decidedOn: row.decidedOn }),
        ...(row.standing === true && { standing: true }),
        ...(row.supersedesId !== undefined && { supersedesId: row.supersedesId as string }),
        ...(why !== undefined && { why }),
    };
};

/**
 * The notes and decisions of a project the caller may open: its active rows (one replaced by a newer one marked), newest
 * first with decisions before notes, and the suggestions their level shows (an author's own; all for `edit` and the owner). The
 * owner also gets the switch and the default level. `null` for a project the caller cannot open and for one whose notes are hidden
 * from them: the two answers are the same. Rows whose copy of the organization is not the project's now are served to nobody.
 */
export const listProjectNotes = authQuery
    .input({ projectId: v.id("projects") })
    .output(
        v.union(
            v.null(),
            v.object({
                level: vLevel,
                manage: v.boolean(),
                notes: v.array(vNoteView),
                settings: v.optional(v.object({ defaultLevel: vLevel, enabled: v.boolean() })),
                truncated: v.boolean(),
            }),
        ),
    )
    .query(async ({ args: { projectId }, ctx: context }) => {
        const { userId } = context.user;
        const access = await noteAccessOf(context, projectId, userId);

        if (!mayOpenNotes(access)) {
            return null;
        }

        const db = systemDb(context);
        // Newest first, so a project past its cap (concurrent creates can pass a soft check) shows its newest rows and says there are more.
        const { page } = await db.projectNotes.findMany({
            consistency: "primary",
            limit: NOTES_LIST_LIMIT,
            orderBy: [{ updatedAt: "desc" }],
            where: { projectId, status: "active" },
        });
        const truncated = page.length > MAX_ACTIVE_NOTES;
        const rows: NoteRow[] = page.slice(0, MAX_ACTIVE_NOTES) as NoteRow[];

        if (access.manage || levelAtLeast(access.level, "suggest")) {
            const suggested = await db.projectNotes.findMany({ consistency: "primary", limit: MAX_SUGGESTED_NOTES, where: { projectId, status: "suggested" } });
            const seeAll = seesAllSuggestions(access);

            rows.push(...(suggested.page as NoteRow[]).filter((row) => seeAll || row.authorId === userId));
        }

        const active = new Map(rows.filter((row) => row.status === "active").map((row) => [row._id as string, row]));
        const replaced = new Set([...active.values()].filter((row) => row.supersedesId !== undefined).map((row) => row.supersedesId as string));
        const notes = rows
            .filter((row) => row.organizationId === access.project.organizationId)
            .toSorted((first, second) => Number(second.kind === "decision") - Number(first.kind === "decision") || second.updatedAt - first.updatedAt)
            .map((row) => viewOf(row, access, userId, active, replaced));
        const { state } = access;

        return {
            level: access.level,
            manage: access.manage,
            notes,
            truncated,
            ...(access.manage && { settings: { defaultLevel: state?.defaultLevel ?? "read", enabled: state?.enabled === true && access.serving } }),
        };
    });

/**
 * The levels the owner set for members, one page, with the project's default and switch. The owner alone: anyone else gets the
 * answer of a project with no notes. Who a user id is comes from the member list the owner already reads.
 */
export const listMemberNoteLevels = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), projectId: v.id("projects") })
    .output(
        v.union(
            v.null(),
            v.object({
                continueCursor: v.union(v.string(), v.null()),
                defaultLevel: vLevel,
                enabled: v.boolean(),
                // `memberId` is the member row a level was set for: it applies to no later one (`noteAccessOf`).
                grants: v.array(v.object({ level: vLevel, memberId: v.string(), updatedAt: v.number(), userId: v.string() })),
                isDone: v.boolean(),
            }),
        ),
    )
    .query(async ({ args: { cursor, projectId }, ctx: context }) => {
        const access = await noteAccessOf(context, projectId, context.user.userId);

        if (access === null || !access.manage || !access.project.organizationId) {
            return null;
        }

        const result = await systemDb(context).projectNoteGrants.findMany({
            consistency: "primary",
            cursor: cursor ?? null,
            limit: 100,
            orderBy: [{ _id: "asc" }],
            where: { organizationId: access.project.organizationId, projectId },
        });

        return {
            continueCursor: result.continueCursor,
            defaultLevel: access.state?.defaultLevel ?? "read",
            enabled: access.state?.enabled === true && access.serving,
            grants: result.page.map((row) => {
                return { level: row.level, memberId: row.memberId, updatedAt: row.updatedAt, userId: row.userId };
            }),
            isDone: result.isDone,
        };
    });

/** Turns the team notes of a project on or off, and sets the level members get without a grant of their own. The owner only. */
export const setTeamNotesEnabled = authMutation
    .use(rateLimit("projects/update"))
    .input({ defaultLevel: v.optional(vLevel), enabled: v.boolean(), projectId: v.id("projects") })
    .output(v.object({ defaultLevel: vLevel, enabled: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        const access = await owningAccess(context, args.projectId, context.user.userId);
        const state = await setNotesEnabled(context, access, {
            enabled: args.enabled,
            ...(args.defaultLevel !== undefined && { defaultLevel: args.defaultLevel }),
        });

        context.log.event("project_notes.switch", {
            actorId: context.user.userId,
            defaultLevel: state.defaultLevel,
            enabled: state.enabled,
            projectId: args.projectId,
        });

        return { defaultLevel: state.defaultLevel, enabled: state.enabled };
    });

/**
 * Sets what one member of the project's organization may do with its notes, or with no `level` lets the project's default apply
 * again. The owner only; the owner's own level cannot be set. Returns the level now set, `null` when the default applies.
 */
export const setMemberNoteLevel = authMutation
    .use(rateLimit("projects/update"))
    .input({ level: v.optional(vLevel), projectId: v.id("projects"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ level: v.union(vLevel, v.null()) }))
    .mutation(async ({ args, ctx: context }) => {
        const access = await owningAccess(context, args.projectId, context.user.userId);
        const grant = await setMemberLevel(context, access, { userId: args.userId, ...(args.level !== undefined && { level: args.level }) });

        return { level: grant?.level ?? null };
    });

/** Adds a note to a project's team notes. A member at `edit` or the owner. */
export const createProjectNote = authMutation
    .use(rateLimit("projects/update"))
    .input({
        body: v.string().max(NOTE_BODY_MAX_BYTES),
        projectId: v.id("projects"),
        /** The entry the form filled its text from, whether or not this one replaces it, or `null` for a blank form. */
        startedFromId: v.optional(v.union(v.id("projectNotes"), v.null())),
        title: v.string().max(NOTE_TITLE_MAX_BYTES),
    })
    .output(v.object({ id: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        requireWriter(access);

        const text = checkNoteTextLogged(context.log, args.projectId, args);
        const row = await createNoteRow(context, access, userId, {
            ...text,
            kind: "note",
            ...(args.startedFromId !== undefined && { startedFromId: args.startedFromId }),
        });

        return { id: row._id as string };
    });

/**
 * Copies one of the caller's own memories into a project's notes: active for `edit` and the owner, a suggestion for `suggest`.
 * Only a memory an API key could read too (`memory/key-reads.ts`): the user's own current fact, not a bot's or a project's, not
 * one learned in an organization (it is used only inside it), not one learned in a chat that is locked now. The text passes the same checks as a typed note. The memory stays as it is, and the
 * note keeps no link to it.
 */
export const promoteMemoryToProjectNote = authMutation
    .use(rateLimit("projects/update"))
    .input({ memoryId: v.id("memories"), projectId: v.id("projects"), title: v.string().max(NOTE_TITLE_MAX_BYTES) })
    .output(v.object({ id: v.string(), status: v.union(v.literal("active"), v.literal("suggested")) }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        requireSuggester(access);

        const stored = await context.db.get("memories", args.memoryId);
        const [memory] = stored === null ? [] : await readableByKey(context, userId, [stored]);

        // Every memory that may not be copied answers as a missing one.
        if (memory === undefined) {
            throw new LunoraError("NOT_FOUND", "Memory not found");
        }

        // Filled in from no other entry: the memory is the caller's own, so the note can be wholly theirs.
        const text = checkNoteTextLogged(context.log, args.projectId, { body: memory.memory, title: args.title });
        const note = { ...text, kind: "note" as const, startedFromId: null };

        if (access.manage || levelAtLeast(access.level, "edit")) {
            const created = await createNoteRow(context, access, userId, note);

            return { id: created._id as string, status: "active" as const };
        }

        const suggested = await suggestNoteRow(context, access, userId, note);

        return { id: suggested._id as string, status: "suggested" as const };
    });

/**
 * Records a decision: what was decided, why, and when (today unless an earlier day is given), optionally replacing an earlier
 * decision of the project. A decision is never changed afterwards: it ends by retiring it or by a newer one replacing it.
 */
export const createProjectDecision = authMutation
    .use(rateLimit("projects/update"))
    .input({
        body: v.string().max(NOTE_BODY_MAX_BYTES),
        decidedOn: v.optional(v.string().max(10)),
        projectId: v.id("projects"),
        standing: v.optional(v.boolean()),
        startedFromId: v.optional(v.union(v.id("projectNotes"), v.null())),
        supersedesId: v.optional(v.id("projectNotes")),
        title: v.string().max(NOTE_TITLE_MAX_BYTES),
        why: v.string().max(NOTE_WHY_MAX_BYTES),
    })
    .output(v.object({ id: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        requireWriter(access);

        const text = checkNoteTextLogged(context.log, args.projectId, args);
        const row = await createNoteRow(context, access, userId, {
            ...text,
            kind: "decision",
            ...(args.decidedOn !== undefined && { decidedOn: args.decidedOn }),
            ...(args.standing === true && { standing: true }),
            ...(args.supersedesId !== undefined && { supersedesId: args.supersedesId }),
            ...(args.startedFromId !== undefined && { startedFromId: args.startedFromId }),
        });

        return { id: row._id as string };
    });

/**
 * Changes the title and body of a note (the owner any; a member at `edit` only their own), or of the caller's own waiting
 * suggestion at `suggest` or above, a suggested decision's reason included. An active decision cannot be changed. `updatedAt`,
 * when given, is the version the text was written from: a row changed since is refused (CONFLICT) rather than overwritten.
 */
export const updateProjectNote = authMutation
    .use(rateLimit("projects/update"))
    .input({
        body: v.string().max(NOTE_BODY_MAX_BYTES),
        noteId: v.id("projectNotes"),
        projectId: v.id("projects"),
        title: v.string().max(NOTE_TITLE_MAX_BYTES),
        updatedAt: v.optional(v.number()),
        why: v.optional(v.string().max(NOTE_WHY_MAX_BYTES)),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        requireSuggester(access);

        const text = checkNoteTextLogged(context.log, args.projectId, {
            body: args.body,
            title: args.title,
            ...(args.why !== undefined && { why: args.why }),
        });

        await updateNoteRow(context, access, userId, args.noteId, text, args.updatedAt);

        return { success: true };
    });

/**
 * Suggests a note or decision, optionally one that replaces an active row of the same kind. A member at `suggest` or above; it is
 * always written as `suggested`, whatever their level, and waits for an accept.
 */
export const suggestProjectNote = authMutation
    .use(rateLimit("projects/update"))
    .input({
        body: v.string().max(NOTE_BODY_MAX_BYTES),
        decidedOn: v.optional(v.string().max(10)),
        kind: v.union(v.literal("decision"), v.literal("note")),
        projectId: v.id("projects"),
        standing: v.optional(v.boolean()),
        startedFromId: v.optional(v.union(v.id("projectNotes"), v.null())),
        supersedesId: v.optional(v.id("projectNotes")),
        title: v.string().max(NOTE_TITLE_MAX_BYTES),
        why: v.optional(v.string().max(NOTE_WHY_MAX_BYTES)),
    })
    .output(v.object({ id: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        requireSuggester(access);

        const decision = args.kind === "decision";
        const text = checkNoteTextLogged(context.log, args.projectId, {
            body: args.body,
            title: args.title,
            ...(decision && { why: args.why ?? "" }),
        });
        const row = await suggestNoteRow(context, access, userId, {
            ...text,
            kind: args.kind,
            ...(decision && args.decidedOn !== undefined && { decidedOn: args.decidedOn }),
            ...(decision && args.standing === true && { standing: true }),
            ...(args.supersedesId !== undefined && { supersedesId: args.supersedesId }),
            ...(args.startedFromId !== undefined && { startedFromId: args.startedFromId }),
        });

        return { id: row._id as string };
    });

/**
 * Makes a waiting suggestion active: a member at `edit` or the owner. `updatedAt` is the version of the suggestion the caller read
 * and `replacedUpdatedAt` that of the row it replaces; either changed since is refused (CONFLICT). A member's own suggestion that
 * replaces another person's row needs someone else.
 */
export const acceptNoteSuggestion = authMutation
    .use(rateLimit("projects/update"))
    .input({ noteId: v.id("projectNotes"), projectId: v.id("projects"), replacedUpdatedAt: v.optional(v.number()), updatedAt: v.number() })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        await acceptSuggestionRow(context, access, userId, args.noteId, {
            updatedAt: args.updatedAt,
            ...(args.replacedUpdatedAt !== undefined && { replacedUpdatedAt: args.replacedUpdatedAt }),
        });

        return { success: true };
    });

/** Ends a waiting suggestion without making it active: a member at `edit` or the owner. */
export const rejectNoteSuggestion = authMutation
    .use(rateLimit("projects/update"))
    .input({ noteId: v.id("projectNotes"), projectId: v.id("projects") })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await openNotes(context, args.projectId, userId);

        await rejectSuggestionRow(context, access, userId, args.noteId);

        return { success: true };
    });

/**
 * Retires a note or decision: the owner any; its author their own, at ANY level that still reaches the project (a member whose
 * level dropped can still pull text that names them). On a waiting suggestion this is its author withdrawing it, or the owner
 * rejecting it. Anyone who cannot see the row gets the answer of a missing note.
 */
export const retireProjectNote = authMutation
    .use(rateLimit("projects/update"))
    .input({ noteId: v.id("projectNotes"), projectId: v.id("projects") })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const access = await noteAccessOf(context, args.projectId, userId);

        if (access === null) {
            throw notFound();
        }

        await retireNoteRow(context, access, userId, args.noteId);

        return { success: true };
    });
