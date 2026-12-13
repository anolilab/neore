import { browserExportUserPrefix } from "../browser/export-pages";

/**
 * The removed callback hosts of the account export, stored a page at a time under the run's prefix (`browser/export-pages.ts`), as the
 * grant revisions are (`agent/export-pages.ts`): no step result or dispatch body carries the rows, and none is cut for a byte budget.
 */

/** Where page `page` of a run's removed hosts is stored: under the run's prefix, so its cleanup and the sweep of a dead run delete it. */
export const revocationsExportPageKey = (prefix: string, page: number): string => `${prefix}event-webhook-revocations-${String(page)}.json`;

/** Stores every page and returns how many there are; `storePage` runs one page as its own workflow step and returns the next cursor. The walk ends only when the cursor is exhausted. */
export const storeAllRevocationPages = async (storePage: (cursor: string | undefined, page: number) => Promise<{ next?: string }>): Promise<number> => {
    let cursor: string | undefined;

    for (let page = 0; ; page += 1) {
        const { next } = await storePage(cursor, page);

        if (next === undefined) {
            return page + 1;
        }

        cursor = next;
    }
};

/** The name of the removed-hosts file in the export, and the object it is stored as: a file of its own, beside the main export. */
export const REVOCATIONS_FILE_NAME = "removed-callback-hosts.json";
/**
 * Under the user's export prefix (`browser/export-pages.ts`), which account erasure deletes whole, but outside every run's own prefix,
 * which the export's cleanup deletes: the file outlives its run (it is the download) and never outlives the account.
 */
export const revocationsExportObjectKey = (userId: string, requestId: string): string =>
    `${browserExportUserPrefix(userId)}${requestId}-${REVOCATIONS_FILE_NAME}`;

/** R2 refuses a part smaller than this, the last one aside. */
export const REVOCATION_PART_BYTES = 5 * 1024 * 1024;

/**
 * Collects text and hands it on in parts of at least `minBytes` (the last may be smaller), so the file is written as it is read and no
 * more than one part, plus the page being added, is held at a time.
 */
export const createPartBuffer = (
    minBytes: number,
    flush: (text: string) => Promise<void>,
): { append: (text: string) => Promise<void>; finish: () => Promise<void> } => {
    const encoder = new TextEncoder();
    let held: string[] = [];
    let heldBytes = 0;

    const send = async (): Promise<void> => {
        const text = held.join("");

        held = [];
        heldBytes = 0;

        await flush(text);
    };

    return {
        append: async (text) => {
            held.push(text);
            heldBytes += encoder.encode(text).byteLength;

            if (heldBytes >= minBytes) {
                await send();
            }
        },
        finish: async () => {
            await send();
        },
    };
};

/**
 * Writes the removed-hosts file from its `pages` stored pages: `{"eventWebhookRevocations":[ ... ]}`, one entry per row (`host`,
 * `revokedAt`). One page is read, parsed and appended at a time, so the file is never one JSON value in memory.
 */
export const writeRevocationsFile = async (
    readPage: (page: number) => Promise<string>,
    pages: number,
    append: (text: string) => Promise<void>,
): Promise<number> => {
    let written = 0;

    await append('{"eventWebhookRevocations":[');

    for (let page = 0; page < pages; page += 1) {
        const stored = JSON.parse(await readPage(page)) as { revocations?: unknown[] };
        const rows = (stored.revocations ?? []).map((row) => JSON.stringify(row));

        if (rows.length > 0) {
            await append(`${written > 0 ? "," : ""}${rows.join(",")}`);
            written += rows.length;
        }
    }

    await append("]}");

    return written;
};
