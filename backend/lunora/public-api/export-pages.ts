import { browserExportUserPrefix } from "../browser/export-pages";

/**
 * The removed callback hosts of the account export, stored a page at a time under the run's prefix (`browser/export-pages.ts`), as the
 * grant revisions are (`agent/export-pages.ts`): no step result or dispatch body carries the rows, and none is cut for a byte budget.
 */

/** Where page `page` of a run's removed hosts is stored: under the run's prefix, so its cleanup and the sweep of a dead run delete it. */
export const revocationsExportPageKey = (prefix: string, page: number): string => `${prefix}event-webhook-revocations-${String(page)}.json`;

/**
 * Page steps one run takes for the removed hosts before it hands the rest to a successor run (500 rows a page). A run has at most 1,024
 * steps (the lowest limit, a Free plan's) and the rest of the export takes under 512 (`export-workflow.test.ts`), so this leaves room.
 */
export const REVOCATION_STEPS_PER_RUN = 256;

/** Where a run left the walk: the next page's number, and the cursor it starts from. */
export interface RevocationResume {
    cursor?: string;
    nextPage: number;
}

/**
 * Stores pages from `resume` (the start without it) until the rows end, or until `maxSteps` pages are stored in this run: then the walk
 * says where to go on (`resume`), for a successor run. `storePage` runs one page as its own workflow step and returns the next cursor.
 * No page is repeated: a successor starts at the page after the last stored one.
 */
export const storeRevocationPages = async (
    storePage: (cursor: string | undefined, page: number) => Promise<{ next?: string }>,
    { maxSteps = REVOCATION_STEPS_PER_RUN, resume }: { maxSteps?: number; resume?: RevocationResume } = {},
): Promise<{ pages: number } | { resume: RevocationResume }> => {
    let cursor = resume?.cursor;
    let page = resume?.nextPage ?? 0;

    for (let steps = 0; ; steps += 1) {
        if (steps >= maxSteps) {
            return { resume: { ...(cursor !== undefined && { cursor }), nextPage: page } };
        }

        const { next } = await storePage(cursor, page);

        page += 1;

        if (next === undefined) {
            return { pages: page };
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
 * Collects text and hands it on in parts of exactly `partBytes` bytes (the last may be smaller): what a page adds past the size is carried
 * into the next part, as R2 wants every part but the last to be the same size. No more than one part, plus the page being added, is held.
 */
export const createPartBuffer = (
    partBytes: number,
    flush: (bytes: Uint8Array) => Promise<void>,
): { append: (text: string) => Promise<void>; finish: () => Promise<void> } => {
    const encoder = new TextEncoder();
    let held = new Uint8Array(0);

    return {
        append: async (text) => {
            const added = encoder.encode(text);
            const merged = new Uint8Array(held.byteLength + added.byteLength);

            merged.set(held, 0);
            merged.set(added, held.byteLength);
            held = merged;

            while (held.byteLength >= partBytes) {
                const part = held.slice(0, partBytes);

                held = held.slice(partBytes);

                await flush(part);
            }
        },
        finish: async () => {
            if (held.byteLength === 0) {
                return;
            }

            const rest = held;

            held = new Uint8Array(0);

            await flush(rest);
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
