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
        // eslint-disable-next-line no-await-in-loop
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

/**
 * Whether a skill is on for the user. Only an explicit `userSkills` row switched on counts: the chat run reads the same
 * rows (`getEnabledSkillsForSystemPrompt`), so the list never shows a skill as on that the run leaves out. An own skill
 * with no row is off, as an organization's or an installed one is.
 */
export const isSkillOn = (rowState: boolean | undefined): boolean => rowState === true;
