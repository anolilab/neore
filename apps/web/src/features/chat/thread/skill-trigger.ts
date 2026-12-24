/**
 * `$` lists skills, in the cloud composer and in a coding agent's. The `$` stands at the start of the text or after a space, and only
 * letters, digits and hyphens follow it, a letter first, so `$20` and `$(cmd)` are text. A bare `$` opens the list only when it is
 * the draft's first character: "it costs 5 $" followed by Enter is a message, not a pick.
 */
const DOLLAR_BEFORE_CURSOR = /(?:^|\s)\$(\p{L}[\p{L}\p{N}_-]*)?$/u;

export interface SkillTrigger {
    query: string;
    /** Where the `$` sits in the text. */
    start: number;
}

export const skillTriggerAtCursor = (text: string, cursor: number): SkillTrigger | null => {
    const before = text.slice(0, cursor);
    const match = DOLLAR_BEFORE_CURSOR.exec(before);

    if (match === null) {
        return null;
    }

    const query = match[1] ?? "";
    const start = before.length - query.length - 1;

    return query === "" && start !== 0 ? null : { query, start };
};

const WORD_BREAK = /[\s_-]+/u;

/** Whether the typed letters start the skill's slug or a word of its name. A description is not searched: `$path` in a sentence must list nothing by chance. */
export const matchesSkillPrefix = (skill: { name: string; slug: string }, query: string): boolean => {
    const wanted = query.toLowerCase();

    return [skill.slug, ...skill.slug.split("-"), ...skill.name.split(WORD_BREAK)].some((word) => word.toLowerCase().startsWith(wanted));
};
