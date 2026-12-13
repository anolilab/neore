/**
 * The removed callback hosts of the account export, stored a page at a time under the run's prefix (`browser/export-pages.ts`), as the
 * grant revisions are (`agent/export-pages.ts`): no step result or dispatch body carries the rows, and none is cut for a byte budget.
 */

/**
 * The most removed-host pages (a workflow step each, `public-api/gdpr.ts#EXPORT_REVOCATION_PAGE` rows) one export stores. With the other
 * sections' steps a run stays under 1,024 steps, the lowest workflow step limit. A user who has more gets no export rather than one that
 * leaves some out ({@link RevocationsExportError}).
 */
export const REVOCATION_EXPORT_PAGES = 128;

/** Where page `page` of a run's removed hosts is stored: under the run's prefix, so its cleanup and the sweep of a dead run delete it. */
export const revocationsExportPageKey = (prefix: string, page: number): string => `${prefix}event-webhook-revocations-${String(page)}.json`;

/** The removed hosts went past {@link REVOCATION_EXPORT_PAGES}: the export fails, never completes with some left out. */
export class RevocationsExportError extends Error {
    public constructor() {
        super(`The removed callback hosts passed ${String(REVOCATION_EXPORT_PAGES)} export pages`);
        this.name = "RevocationsExportError";
    }
}

/** Stores every page and returns how many there are; `storePage` runs one page as its own workflow step and returns the next cursor. */
export const storeAllRevocationPages = async (storePage: (cursor: string | undefined, page: number) => Promise<{ next?: string }>): Promise<number> => {
    let cursor: string | undefined;

    for (let page = 0; page < REVOCATION_EXPORT_PAGES; page += 1) {
        const { next } = await storePage(cursor, page);

        if (next === undefined) {
            return page + 1;
        }

        cursor = next;
    }

    throw new RevocationsExportError();
};

/** The `pages` stored pages read back in order: every removed host, none left out. */
export const readAllRevocationPages = async (readPage: (page: number) => Promise<string>, pages: number): Promise<unknown[]> => {
    const revocations: unknown[] = [];

    for (let page = 0; page < pages; page += 1) {
        const stored = JSON.parse(await readPage(page)) as { revocations?: unknown[] };

        revocations.push(...(stored.revocations ?? []));
    }

    return revocations;
};
