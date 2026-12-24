import type { Doc } from "../_generated/dataModel";
import type { StoredRow } from "../lib/stored-row";

/** Rows one query reads for the skills list. */
export const SKILLS_PAGE = 200;

/**
 * The most rows one source (the account's own, its organization's, its installed ones) adds to the list, over all pages.
 * Past it the list is cut: the account has more skills than any screen lists.
 */
export const MAX_LISTED_SKILLS = 1000;

export interface SkillsPage<T> {
    continueCursor: string | null;
    isDone: boolean;
    rows: T[];
}

/** Reads one source page by page, up to `MAX_LISTED_SKILLS` rows. */
export const readSkillPages = async <T>(readPage: (cursor: string | undefined) => Promise<SkillsPage<T>>): Promise<T[]> => {
    const rows: T[] = [];
    let cursor: string | undefined;

    while (rows.length < MAX_LISTED_SKILLS) {
        // Pages are read one after another: each one starts where the last ended.
        const page = await readPage(cursor);

        rows.push(...page.rows);

        if (page.isDone || page.continueCursor === null) {
            break;
        }

        cursor = page.continueCursor;
    }

    return rows.slice(0, MAX_LISTED_SKILLS);
};

/** Splits ids into the groups one point-read query takes, keeping at most `MAX_LISTED_SKILLS` of them. */
export const idGroups = <T>(ids: T[]): T[][] => {
    const kept = ids.slice(0, MAX_LISTED_SKILLS);
    const groups: T[][] = [];

    for (let start = 0; start < kept.length; start += SKILLS_PAGE) {
        groups.push(kept.slice(start, start + SKILLS_PAGE));
    }

    return groups;
};

/** A skill as the list returns it: the stored row with what the caller may do with it and whether it is switched on. */
export type ListedSkill = StoredRow<Doc<"skills">> & {
    canEdit: boolean;
    /** May offer a change the owner decides (access level `suggest`). */
    canSuggest: boolean;
    /** On only with a `userSkills` row switched on: the chat run reads the same rows, so an own skill with no row is off. */
    enabled: boolean;
    /** Installed from the marketplace: not editable here, fork to change it. */
    isInstalled: boolean;
};
