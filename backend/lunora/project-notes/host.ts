/**
 * The team notes a coding agent on a paired computer is told (`acp/lib/host-context-send.ts`): only the ones the person sending
 * wrote, all of them theirs. Another person's note never reaches a paired computer, whatever the sender's level lets them read,
 * because an agent there may approve its own tools. Decided by their level like a run's, read inside the send's own transaction.
 *
 * Statements: a project with no switch on costs 1; else the access check (an owner 4, a member 7), and only when the guidance is
 * composed again, one page of the sender's rows and, where they have any, one of the project's replacements.
 */
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { systemDb } from "../lib/rls/scope";
import { noteAccessOf } from "./access";
import { teamNoteLine } from "./frame";
import { MAX_ACTIVE_NOTES } from "./limits";
import { isWhollyBy } from "./notes";
import { type NoteRow, noteEntryOf } from "./rows";

export interface HostTeamNotesKey {
    organizationId: string;
    ownerId: string;
    /** Changes with every note, level and switch, and with the sender's own level: part of what decides a re-send. */
    stamp: string;
}

export interface HostTeamNote {
    line: string;
    title: string;
}

/** What `userId` may be sent of the project's notes right now, or `undefined`: switched off, unreadable or hidden from them. */
export const hostTeamNotesKey = async (ctx: MutationCtx | QueryCtx, projectId: Id<"projects">, userId: string): Promise<HostTeamNotesKey | undefined> => {
    // The cheap answer first: most projects never turned the notes on.
    const state = await systemDb(ctx).projectNoteState.findFirst({ consistency: "primary", where: { projectId } });

    if (state === null || !state.enabled || state.deletingAt) {
        return undefined;
    }

    const access = await noteAccessOf(ctx, projectId, userId);

    if (access === null || !access.serving || (!access.manage && access.level === "hidden")) {
        return undefined;
    }

    return {
        organizationId: access.project.organizationId!,
        ownerId: access.project.userId!,
        stamp: `${String(access.state!.revision)}:${access.manage ? "owner" : access.level}`,
    };
};

/**
 * The active rows `userId` wrote in this project that are wholly theirs (`notes.ts#isWhollyBy`) and that no active row
 * replaces, newest first. The author is part of the read, so another person's note is never a candidate. A row of theirs that
 * someone else changed, or that started from another person's (`othersWrote`, set for good), holds that person's words.
 */
const ownNoteRows = async (ctx: MutationCtx | QueryCtx, projectId: Id<"projects">, userId: string, organizationId: string): Promise<NoteRow[]> => {
    const db = systemDb(ctx);
    const { page: written } = await db.projectNotes.findMany({
        consistency: "primary",
        limit: MAX_ACTIVE_NOTES + 1,
        orderBy: [{ updatedAt: "desc" }],
        where: { authorId: userId, projectId, status: "active" },
    });
    const own = (written as NoteRow[]).filter((row) => row.organizationId === organizationId && isWhollyBy(row, userId));

    if (own.length === 0) {
        return [];
    }

    // Another person's row may replace one of these before the write that retires it lands; only the id it names is used.
    const { page: replacements } = await db.projectNotes.findMany({
        consistency: "primary",
        limit: MAX_ACTIVE_NOTES + 1,
        orderBy: [{ updatedAt: "desc" }],
        where: { projectId, status: "active", supersedesId: { isNull: false } },
    });
    const replaced = new Set((replacements as NoteRow[]).filter((row) => row.organizationId === organizationId).map((row) => row.supersedesId as string));

    return own.filter((row) => !replaced.has(row._id as string));
};

/** The sender's own notes to tell the agent, standing decisions first, then decisions, then notes, each newest first. */
export const hostTeamNotes = async (ctx: MutationCtx | QueryCtx, projectId: Id<"projects">, userId: string, key: HostTeamNotesKey): Promise<HostTeamNote[]> => {
    const rows = await ownNoteRows(ctx, projectId, userId, key.organizationId);
    const rank = (row: NoteRow): number => {
        if (row.kind !== "decision") {
            return 2;
        }

        return row.standing === true ? 0 : 1;
    };

    return rows
        .toSorted((first, second) => rank(first) - rank(second))
        .map((row) => {
            return { line: teamNoteLine(noteEntryOf(row, userId, key.ownerId)), title: row.title };
        });
};
