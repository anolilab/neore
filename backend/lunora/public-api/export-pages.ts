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

/**
 * The removed-hosts file's name, the same in the export's main file (which names it) and in the object's key, so what the main file says is
 * the name of the file that is downloaded.
 */
export const revocationsExportFileName = (requestId: string): string => `removed-callback-hosts-${requestId}.json`;

/**
 * Under the user's export prefix (`browser/export-pages.ts`), which account erasure deletes whole, but outside every run's own prefix,
 * which the export's cleanup deletes: the file outlives its run (it is the download) and never outlives the account.
 */
export const revocationsExportObjectKey = (userId: string, requestId: string): string =>
    `${browserExportUserPrefix(userId)}${revocationsExportFileName(requestId)}`;

/**
 * Completes the upload, once: a completion that fails after it took effect (the answer was lost, and the step runs again) finds the
 * finished object and counts as done; any other failure is thrown.
 */
export const completeUploadOnce = async (complete: () => Promise<void>, exists: () => Promise<boolean>): Promise<void> => {
    try {
        await complete();
    } catch (error) {
        if (!(await exists())) {
            throw error;
        }
    }
};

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

/**
 * Page reads one assembly step makes at most: each is a Worker subrequest, and a Free plan's invocation allows 50, with the parts the
 * step uploads and its carry object on top.
 */
export const REVOCATION_PAGES_PER_STEP = 40;

/** The assembly's progress between steps: the upload, the parts already in it, and the rows written (for the commas). */
export interface RevocationAssemblyState {
    parts: { etag: string; partNumber: number }[];
    uploadId?: string;
    written: number;
}

/** What one assembly step does to storage; the action implements it over R2, the test over a fake. */
export interface RevocationAssemblyIo {
    /** Whether the finished file is already there: a replay of the last step finds the upload completed, and ends without uploading again. */
    alreadyComplete?: () => Promise<boolean>;
    /** Completes the upload from its parts. */
    complete: (uploadId: string, parts: RevocationAssemblyState["parts"]) => Promise<void>;
    /** The bytes the step before it left (under the page it ends at): less than one part. */
    readCarry: (page: number) => Promise<Uint8Array | null>;
    readPage: (page: number) => Promise<string>;
    /** The file in one write: for one that never reached a part. */
    storeWhole: (bytes: Uint8Array) => Promise<void>;
    /** Uploads one part, opening the upload first when `uploadId` is absent. */
    uploadPart: (uploadId: string | undefined, partNumber: number, bytes: Uint8Array) => Promise<{ etag: string; partNumber: number; uploadId: string }>;
    writeCarry: (page: number, bytes: Uint8Array) => Promise<void>;
}

/**
 * One step of the removed-hosts file's assembly: pages `fromPage` up to `groupSize` more are read and appended, every full part is
 * uploaded at exactly `partBytes`, and what is left goes to a carry object under the page the step ends at, for the next step. A retried
 * step reads the carry of its own start, which only the step before it wrote, so a retry is the same step. The last step also ends the
 * file and completes the upload. Idempotent per step: a part number written twice is the same part.
 */
export const assembleRevocationsStep = async (
    io: RevocationAssemblyIo,
    {
        fromPage,
        groupSize = REVOCATION_PAGES_PER_STEP,
        pages,
        partBytes = REVOCATION_PART_BYTES,
        state,
    }: {
        fromPage: number;
        groupSize?: number;
        pages: number;
        partBytes?: number;
        state: RevocationAssemblyState;
    },
): Promise<{ done: boolean; nextPage: number; state: RevocationAssemblyState }> => {
    const encoder = new TextEncoder();
    const parts = [...state.parts];
    let { uploadId, written } = state;
    let held = fromPage === 0 ? new Uint8Array(0) : ((await io.readCarry(fromPage)) ?? new Uint8Array(0));

    const append = async (text: string): Promise<void> => {
        const added = encoder.encode(text);
        const merged = new Uint8Array(held.byteLength + added.byteLength);

        merged.set(held, 0);
        merged.set(added, held.byteLength);
        held = merged;

        while (held.byteLength >= partBytes) {
            const part = held.slice(0, partBytes);

            held = held.slice(partBytes);

            const uploaded = await io.uploadPart(uploadId, parts.length + 1, part);

            uploadId = uploaded.uploadId;
            parts.push({ etag: uploaded.etag, partNumber: uploaded.partNumber });
        }
    };

    if (fromPage === 0) {
        await append('{"eventWebhookRevocations":[');
    }

    const end = Math.min(pages, fromPage + groupSize);

    // A replay of the step that ends the file, after it completed: the finished object is the answer, and nothing is read or uploaded again.
    if (end >= pages && io.alreadyComplete !== undefined && (await io.alreadyComplete())) {
        return { done: true, nextPage: end, state };
    }

    for (let page = fromPage; page < end; page += 1) {
        const stored = JSON.parse(await io.readPage(page)) as { revocations?: unknown[] };
        const rows = (stored.revocations ?? []).map((row) => JSON.stringify(row));

        if (rows.length > 0) {
            await append(`${written > 0 ? "," : ""}${rows.join(",")}`);
            written += rows.length;
        }
    }

    if (end < pages) {
        await io.writeCarry(end, held);

        return { done: false, nextPage: end, state: { parts, ...(uploadId !== undefined && { uploadId }), written } };
    }

    await append("]}");

    if (uploadId === undefined) {
        await io.storeWhole(held);
    } else {
        if (held.byteLength > 0) {
            const uploaded = await io.uploadPart(uploadId, parts.length + 1, held);

            parts.push({ etag: uploaded.etag, partNumber: uploaded.partNumber });
        }

        await io.complete(uploadId, parts);
    }

    return { done: true, nextPage: end, state: { parts, ...(uploadId !== undefined && { uploadId }), written } };
};
