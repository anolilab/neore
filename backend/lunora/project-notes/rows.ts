/** A project's active notes as a run is given them: the rows, filtered; and one row as its reader sees it, a paired computer's too. */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { StoredRow } from "../lib/stored-row";
import type { TeamNoteEntry } from "./frame";
import { MAX_ACTIVE_NOTES } from "./limits";
import { dayOf } from "./text";

export type NoteRow = StoredRow<Doc<"projectNotes">>;

/**
 * The active rows of `projectId` whose organization copy is `organizationId`, newest first, without the ones another active row
 * replaces (whether or not the write that retires them landed). At most the cap: a project past it (a soft check under a race)
 * gives its newest rows, and `over` says how many were read.
 */
export const activeNoteRows = async (db: QueryCtx["db"], projectId: Id<"projects">, organizationId: string): Promise<{ over?: number; rows: NoteRow[] }> => {
    const { page } = await db.projectNotes.findMany({
        consistency: "primary",
        limit: MAX_ACTIVE_NOTES + 1,
        orderBy: [{ updatedAt: "desc" }],
        where: { projectId, status: "active" },
    });
    const rows = (page.slice(0, MAX_ACTIVE_NOTES) as NoteRow[]).filter((row) => row.organizationId === organizationId);
    const replaced = new Set(rows.map((row) => row.supersedesId as string | undefined));

    return { rows: rows.filter((row) => !replaced.has(row._id as string)), ...(page.length > MAX_ACTIVE_NOTES && { over: page.length }) };
};

/** `row` as `readerId` reads it in a project `ownerId` owns: no id and no name, only who its author is to the reader. */
export const noteEntryOf = (row: NoteRow, readerId: string, ownerId: string): TeamNoteEntry => {
    let by: TeamNoteEntry["by"] = "teammate";

    // An erased author's "" is nobody's id, so it reads as a teammate.
    if (row.authorId === readerId) {
        by = "you";
    } else if (row.authorId === ownerId) {
        by = "owner";
    }

    return {
        body: row.body,
        by,
        day: row.decidedOn ?? dayOf(row.updatedAt),
        kind: row.kind,
        title: row.title,
        ...(row.standing === true && { standing: true }),
        ...(row.why && { why: row.why }),
    };
};
