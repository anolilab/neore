/** Runs one page as its own workflow step, given the cursor and the page number (for the step's name). */
type ReadPage = (cursor: string | null, page: number) => Promise<unknown>;

/**
 * Walks every page of one of the user's lists for the export workflow, and answers its rows. A result without a cursor ends the
 * walk, which is also how a step recorded before paging existed replays.
 */
const collectAll = async (rows: string, readPage: ReadPage): Promise<unknown[]> => {
    const collected: unknown[] = [];
    let cursor: string | null = null;

    for (let page = 0; ; page += 1) {
        const result = (await readPage(cursor, page)) as { [key: string]: unknown; cursor?: string | null };

        collected.push(...((result[rows] as unknown[] | undefined) ?? []));

        if (!result.cursor) {
            return collected;
        }

        cursor = result.cursor;
    }
};

export const collectAllReviewDrafts = async (readPage: ReadPage): Promise<{ drafts: unknown[] }> => {
    return { drafts: await collectAll("drafts", readPage) };
};

/** One workflow step per page: a guide can be large. */
export const collectAllGuides = async (readPage: ReadPage): Promise<{ guides: unknown[] }> => {
    return { guides: await collectAll("guides", readPage) };
};

export const collectAllPullRequestThreads = async (readPage: ReadPage): Promise<{ links: unknown[] }> => {
    return { links: await collectAll("links", readPage) };
};

export const collectAllViewedMarks = async (readPage: ReadPage): Promise<{ pullRequests: unknown[] }> => {
    return { pullRequests: await collectAll("pullRequests", readPage) };
};

export const collectAllFindings = async (readPage: ReadPage): Promise<{ pullRequests: unknown[] }> => {
    return { pullRequests: await collectAll("pullRequests", readPage) };
};

export const collectAllQueueSkips = async (readPage: ReadPage): Promise<{ skips: unknown[] }> => {
    return { skips: await collectAll("skips", readPage) };
};
