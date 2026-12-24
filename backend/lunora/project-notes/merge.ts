/**
 * The team notes in a guest merge: every column that names the guest is re-pointed at the account it became, a page a call, in the
 * merge's own step (`reassignProjectNoteRowsPage` in `lib/account-merge.ts`) so the tables' reads do not take room from the loop
 * that walks the other `.global()` tables.
 *
 * Budget: a call reads at most three tables and writes one page of one of them, 23 `.global()` statements or fewer (a read is one, a
 * write two): the notes' page of {@link NOTES_PAGE} is 1 + 2 x 10, the grants' of {@link GRANTS_PAGE} is 1 + 6 x (1 read + 2) = 19,
 * the state rows' 1 + 2 x 10, after at most two reads that found nothing. A re-pointed row stops matching, so the drain ends, and a
 * call repeated does nothing twice.
 */
import type { MutationCtx } from "../_generated/server";

const NOTES_PAGE = 10;
const GRANTS_PAGE = 6;

/** The columns of a row that name `from`, set to `to`. */
const movedColumns = (row: object, columns: ReadonlyArray<string>, from: string, to: string): Record<string, string> =>
    Object.fromEntries(columns.filter((column) => (row as Record<string, unknown>)[column] === from).map((column) => [column, to]));

const NOTE_COLUMNS = ["authorId", "updatedById", "retiredById", "ownerId"] as const;

/** One page of the guest's rows moved to `to`: notes first, then grants, then the state rows. `hasMore` is false once none is left. */
export const mergeProjectNoteRowsPage = async (ctx: Pick<MutationCtx, "db">, from: string, to: string): Promise<{ hasMore: boolean; moved: number }> => {
    const notes = await ctx.db.projectNotes.findMany({
        consistency: "primary",
        limit: NOTES_PAGE,
        where: {
            OR: NOTE_COLUMNS.map((column) => {
                return { [column]: from };
            }),
        },
    });

    if (notes.page.length > 0) {
        for (const row of notes.page) {
            await ctx.db.patch("projectNotes", row._id, movedColumns(row, NOTE_COLUMNS, from, to));
        }

        return { hasMore: true, moved: notes.page.length };
    }

    const grants = await ctx.db.projectNoteGrants.findMany({
        consistency: "primary",
        limit: GRANTS_PAGE,
        where: { OR: [{ ownerId: from }, { userId: from }] },
    });

    if (grants.page.length > 0) {
        for (const row of grants.page) {
            // One grant a member and project: where the new account already has one on the project, it wins and the guest's goes.
            const kept =
                row.userId === from
                    ? await ctx.db.projectNoteGrants.findFirst({ consistency: "primary", where: { projectId: row.projectId, userId: to } })
                    : null;

            await (kept === null
                ? ctx.db.patch("projectNoteGrants", row._id, movedColumns(row, ["ownerId", "userId"], from, to))
                : ctx.db.delete("projectNoteGrants", row._id));
        }

        return { hasMore: true, moved: grants.page.length };
    }

    const states = await ctx.db.projectNoteState.findMany({ consistency: "primary", limit: NOTES_PAGE, where: { ownerId: from } });

    for (const row of states.page) {
        await ctx.db.patch("projectNoteState", row._id, { ownerId: to });
    }

    return { hasMore: states.page.length > 0, moved: states.page.length };
};
