/** A chat as the switcher lists it. A locked chat has no title: only its placeholder may show. */
export interface RecentChat {
    isLocked: boolean;
    threadId: string;
    title?: string;
}

/** The fields of a list row the switcher reads. */
export interface ListedChat {
    _creationTime?: number;
    _id: string;
    lastReplyAt?: number;
    lockedAt?: number;
    status?: string;
    title?: string;
    updatedAt?: number;
}

/** How many chats the switcher lists. */
export const RECENT_CHATS_SHOWN = 9;
/** Visits kept: more than are listed, since a visited chat can be archived or deleted since. */
const VISITS_KEPT = 30;

/** The visits with `threadId` as the newest one. */
export const withVisit = (visits: ReadonlyArray<string>, threadId: string): string[] =>
    [threadId, ...visits.filter((id) => id !== threadId)].slice(0, VISITS_KEPT);

const activityOf = (chat: ListedChat): number => Math.max(chat.lastReplyAt ?? 0, chat.updatedAt ?? 0, chat._creationTime ?? 0);

/**
 * The chats the switcher steps through: the open one first, then the ones visited in this window, newest visit first, then the
 * sidebar's by last activity, so the switcher also works right after a reload. A visited chat the sidebar's page does not hold
 * (an older one, or one shared with the person) comes from `visitedOffList`; one that neither knows is gone and is left out, as
 * is an archived one that is not open.
 */
export const recentChats = (
    visits: ReadonlyArray<string>,
    listed: ReadonlyArray<ListedChat>,
    visitedOffList: ReadonlyMap<string, ListedChat>,
    openThreadId: string | undefined,
): RecentChat[] => {
    const known = new Map(visitedOffList);

    for (const chat of listed) {
        known.set(chat._id, chat);
    }

    const byActivity = listed.toSorted((a, b) => activityOf(b) - activityOf(a)).map((chat) => chat._id);
    const order = new Set([...(openThreadId === undefined ? [] : [openThreadId]), ...visits, ...byActivity]);

    return [...order]
        .flatMap((threadId) => {
            const chat = known.get(threadId);

            if (chat === undefined || (chat.status === "archived" && threadId !== openThreadId)) {
                return [];
            }

            const isLocked = chat.lockedAt !== undefined && chat.lockedAt !== null;

            return [{ isLocked, threadId, title: isLocked ? undefined : chat.title }];
        })
        .slice(0, RECENT_CHATS_SHOWN);
};

type SwitchKeyEvent = Pick<KeyboardEvent, "altKey" | "code" | "ctrlKey" | "metaKey" | "shiftKey">;

/**
 * Which way a keystroke steps through the recent chats, or `undefined`. Control is the literal Control key on every system. The
 * key is the one left of 1 (`Backquote`), whatever it types on this layout; `IntlBackslash` is that key on an ISO Mac keyboard,
 * where Chromium and Safari report the two swapped. A browser keeps Ctrl+Tab for its own tabs, so that chord works only in the
 * desktop app.
 */
export const switchStepOf = (event: SwitchKeyEvent, options: { inDesktopShell: boolean; isMac: boolean }): -1 | 1 | undefined => {
    if (!event.ctrlKey || event.altKey || event.metaKey) {
        return undefined;
    }

    const isSwitchKey = event.code === "Backquote" || (options.isMac && event.code === "IntlBackslash") || (options.inDesktopShell && event.code === "Tab");

    if (!isSwitchKey) {
        return undefined;
    }

    return event.shiftKey ? -1 : 1;
};
