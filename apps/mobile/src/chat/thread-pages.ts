import type { ThreadPage } from "@/offline/thread-list";

import { isListed } from "./thread-removals";

/**
 * Reads pages from `cursor`, showing each, until one holds a chat the list shows, the list ends, `isCurrent` says the list was
 * read again meanwhile, or `maxPages` were read. A page made only of archived chats adds no row to scroll to the end of, so the
 * next one is read at once.
 */
export const readPagesUntilListed = async ({
    cursor,
    fetchPage,
    isCurrent,
    maxPages,
    show,
}: {
    cursor: string | null;
    fetchPage: (cursor: string | null) => Promise<ThreadPage>;
    isCurrent: () => boolean;
    maxPages: number;
    show: (page: ThreadPage) => void;
}): Promise<void> => {
    let from = cursor;

    for (let pagesRead = 0; pagesRead < maxPages; pagesRead += 1) {
        // eslint-disable-next-line no-await-in-loop -- each page's cursor comes from the one before it
        const page = await fetchPage(from);

        show(page);

        if (!isCurrent() || page.isDone || page.rows.some((row) => isListed(row))) {
            return;
        }

        from = page.continueCursor;
    }
};
