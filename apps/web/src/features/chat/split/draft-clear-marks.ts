/**
 * `neore-draft-cleared:<userId | *>`: `<ms>:<random>`, written each time a tab removes that account's drafts (every account's for
 * `*`). Not a draft key. Tabs compare the whole value, never its time, so a clock set back cannot pass an old clear off as new.
 * Apart from the drafts' modules, so the editor's own draft (`features/workflow/utils/held-draft.ts`) reads it without loading them.
 */
export const CLEARED_KEY_PREFIX = "neore-draft-cleared:";
export const ALL_ACCOUNTS = "*";

/** The clear markers that concern `userId` (its own, then every account's), "" for none or unreadable. A change is a new clear. */
export const draftClearMarks = (userId: string): string[] => {
    try {
        return [userId, ALL_ACCOUNTS].map((account) => globalThis.localStorage.getItem(`${CLEARED_KEY_PREFIX}${account}`) ?? "");
    } catch {
        return ["", ""];
    }
};
