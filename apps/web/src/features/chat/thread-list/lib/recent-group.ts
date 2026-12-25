/**
 * While the ordinary list is short, its four date sections (Today, Last 7 days, Last month, Older) are one "Recent" section: a
 * heading per two or three chats says nothing the row's own age does not.
 *
 * The rule has a gap so a list that hovers around the limit does not switch shape on each new chat: it splits above
 * `RECENT_LIMIT` chats and merges again only at `RECENT_RESUME` or fewer. In between it keeps the shape it had.
 */
export const RECENT_LIMIT = 10;

export const RECENT_RESUME = 8;

/**
 * Whether `count` chats in the date sections are few enough to be one section, given this answer for the list before (`null` when
 * there was none: a list that has just loaded, or the stored copy of one). Without a list before, the shape depends on the count
 * alone, so the stored copy and the first live list give the same shape for the same count of chats.
 */
export const fitsInRecent = (count: number, previous: boolean | null): boolean => {
    if (count <= RECENT_RESUME) {
        return true;
    }

    if (count > RECENT_LIMIT) {
        return false;
    }

    return previous ?? true;
};
