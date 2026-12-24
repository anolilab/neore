import type { ThreadPage } from "@/offline/thread-list";
import type { ThreadRow } from "@/offline/types";

/**
 * Reads pages from `cursor`, showing each, until one holds a chat the list shows (`isShown`), the list ends, `isCurrent` says the list was
 * read again meanwhile, or `maxPages` were read. A page made only of hidden chats (archived, or folded away) adds no row to scroll to the end of, so the
 * next one is read at once.
 */
export const readPagesUntilListed = async ({
    cursor,
    fetchPage,
    isCurrent,
    isShown,
    maxPages,
    show,
}: {
    cursor: string | null;
    fetchPage: (cursor: string | null) => Promise<ThreadPage>;
    isCurrent: () => boolean;
    isShown: (row: ThreadRow) => boolean;
    maxPages: number;
    show: (page: ThreadPage) => void;
}): Promise<void> => {
    let from = cursor;

    for (let pagesRead = 0; pagesRead < maxPages; pagesRead += 1) {
        // eslint-disable-next-line no-await-in-loop -- each page's cursor comes from the one before it
        const page = await fetchPage(from);

        show(page);

        if (!isCurrent() || page.isDone || page.rows.some((row) => isShown(row))) {
            return;
        }

        from = page.continueCursor;
    }
};
