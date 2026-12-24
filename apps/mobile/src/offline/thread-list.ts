import { forgetChatFiles, keepChatFiles } from "../chat/files/file-tools";
import { returnedPrompts } from "../chat/returned-prompts";
import type { ScopedCache } from "./cache";
import { isNetworkFailure } from "./connectivity";
import { mergeRows } from "./merge";
import { settleQuietly } from "./quietly";
import type { CollectionRow, ThreadRow } from "./types";

export const OFFLINE_EMPTY_NOTICE = "You are offline and nothing is saved on this device yet.";

export interface ThreadPage {
    /** The person's collections as this read answered them: the whole list, not a page of it. Absent for a page that carries none. */
    collections?: CollectionRow[];
    continueCursor: string | null;
    /** Threads whose delete has started: refused for good, and forgotten like a locked one. */
    deletedIds?: ReadonlySet<string>;
    isDone: boolean;
    /** Locked threads are listed as stubs: their title is content, so they are never saved. Threads being deleted are in it too: nothing of them stays. */
    lockedIds: ReadonlySet<string>;
    rows: ThreadRow[];
}

export type LiveThreadListRead
    = { kind: "failed"; message: string } | { kind: "page"; page: ThreadPage; startedAt: number } | { kind: "unreachable" };

/**
 * The first live page joined with the saved rows it does not reach (the page holds 100; the cache up to 200), the newer
 * copy of each thread winning. Without this the screen would show 100 rows where it had 200, until more pages load.
 */
export const combineFirstPage = (pageRows: ReadonlyArray<ThreadRow>, cachedRows: ReadonlyArray<ThreadRow>): ThreadRow[] =>
    mergeRows(pageRows, cachedRows).toSorted((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));

/** The saved list. An unreadable cache is an empty one. */
export const loadCachedThreads = async (cache: ScopedCache | undefined): Promise<ThreadRow[]> => {
    try {
        return await cache?.loadThreads() ?? [];
    } catch {
        return [];
    }
};

/** The saved collection list. An unreadable cache is an empty one. */
export const loadCachedCollections = async (cache: ScopedCache | undefined): Promise<CollectionRow[]> => {
    try {
        return await cache?.loadCollections() ?? [];
    } catch {
        return [];
    }
};

/**
 * Saves one live page, stamped with the moment its read began. A locked thread is forgotten instead. Only a page
 * that is the whole list (the first page, and the end of it) may prune: a thread missing from a partial page proves
 * nothing, but one missing from the complete list is gone from the server.
 */
export const persistThreadPage = (cache: ScopedCache | undefined, page: ThreadPage, { isComplete, startedAt }: { isComplete: boolean; startedAt: number }): void => {
    settleQuietly(cache?.saveThreads(page.rows.filter((thread) => !page.lockedIds.has(thread.id) && !page.deletedIds?.has(thread.id)), { syncedAt: startedAt }));
    settleQuietly(cache?.forgetThreads([...page.lockedIds, ...page.deletedIds ?? []]));
    // Also with no cache to save in: the files are there all the same.
    forgetChatFiles([...page.lockedIds, ...page.deletedIds ?? []]);

    // Every page answers with the whole collection list, so any read may replace the saved one (an older read is refused by its stamp).
    if (page.collections !== undefined) {
        settleQuietly(cache?.saveCollections(page.collections, { syncedAt: startedAt }));
    }

    // A locked chat shows no content, and a prompt kept for it is content: it goes too, until a read of the chat succeeds.
    for (const lockedId of page.lockedIds) {
        returnedPrompts.forget(lockedId, startedAt);
    }

    const deletedIds = page.deletedIds ?? new Set<string>();

    for (const deletedId of deletedIds) {
        returnedPrompts.forget(deletedId, startedAt, { isGone: true });
    }

    if (isComplete) {
        const liveIds = page.rows.map((thread) => thread.id);

        settleQuietly(cache?.pruneThreads(liveIds, { readStartedAt: startedAt }));
        keepChatFiles(liveIds, { readStartedAt: startedAt });
    }
};

/**
 * What only the first read of the list can say: it lists every chat that is in a collection, wherever it sits, so a saved chat it
 * does not list is in none now (taken out here or on another device, which moves no stamp that would let the live row win).
 */
const unfileUnlisted = (cache: ScopedCache | undefined, page: ThreadPage, startedAt: number): void => {
    if (page.collections !== undefined) {
        settleQuietly(cache?.unfileThreads(page.rows.map((thread) => thread.id), { readStartedAt: startedAt }));
    }
};

/**
 * The first live page, saved on success. A failure is handed back as a value and touches nothing: the rows already
 * on screen and in the cache stay, and the next read (a reconnect) simply tries again.
 */
export const readLiveThreadList = async ({
    cache,
    fetchFirstPage,
    now = Date.now,
}: {
    cache: ScopedCache | undefined;
    fetchFirstPage: (startedAt: number) => Promise<ThreadPage>;
    now?: () => number;
}): Promise<LiveThreadListRead> => {
    const startedAt = now();

    try {
        const page = await fetchFirstPage(startedAt);

        persistThreadPage(cache, page, { isComplete: page.isDone, startedAt });
        unfileUnlisted(cache, page, startedAt);

        return { kind: "page", page, startedAt };
    } catch (error: unknown) {
        if (isNetworkFailure(error)) {
            return { kind: "unreachable" };
        }

        return { kind: "failed", message: error instanceof Error ? error.message : "Could not load chats." };
    }
};

/**
 * What to say above the list, or nothing. It is worked out from the current state each render, so it ends with the
 * outage that caused it and never sticks after a reconnect.
 */
export const listNotice = ({
    cacheChecked,
    isOffline,
    loadError,
    rowCount,
}: {
    cacheChecked: boolean;
    isOffline: boolean;
    loadError: string | undefined;
    rowCount: number;
}): string | undefined => {
    if (loadError !== undefined) {
        return loadError;
    }

    return isOffline && cacheChecked && rowCount === 0 ? OFFLINE_EMPTY_NOTICE : undefined;
};
