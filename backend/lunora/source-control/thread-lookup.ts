/** Looking for one thread of a pull request, among those on its lines and the comments on it as a whole. */
import type { HostDriver } from "./driver";
import { isHostCapabilityAvailable } from "./capabilities";
import type { HostRequest } from "./origin-fetch";
import type { CursorPage, Discussion, PullRequestRef, ReviewThread } from "./types";

/** Pages of a list read to find a thread by its id. */
export const MAX_THREAD_SEARCH_PAGES = 10;

const findIn = async <T extends { id: string }>(readPage: (after: string | null) => Promise<CursorPage<T>>, threadId: string): Promise<T | undefined> => {
    let after: string | null = null;

    for (let read = 0; read < MAX_THREAD_SEARCH_PAGES; read += 1) {
        const page: CursorPage<T> = await readPage(after);
        const thread = page.items.find((item) => item.id === threadId);

        if (thread !== undefined || !page.hasMore) {
            return thread;
        }

        after = page.endCursor;
    }

    return undefined;
};

/** The thread, or `undefined` when it is not there or not within the pages read. */
export const findThreadOn = async (
    driver: HostDriver,
    request: HostRequest,
    ref: PullRequestRef,
    threadId: string,
): Promise<Discussion | ReviewThread | undefined> => {
    const { listDiscussions } = driver;
    const onLines = await findIn(async (after) => await driver.listThreads(request, ref, after), threadId);

    if (onLines !== undefined || listDiscussions === undefined || !isHostCapabilityAvailable(driver.view.capabilities, "review.resolveDiscussions")) {
        return onLines;
    }

    return await findIn(async (after) => await listDiscussions(request, ref, after), threadId);
};
