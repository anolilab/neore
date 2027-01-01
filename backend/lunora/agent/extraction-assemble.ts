/**
 * The text of a finished document job (`services/document-jobs`), assembled into the shape `lib/extracted-text.ts` describes.
 *
 * The Worker leaves one JSON object per slice of pages and a manifest under `extracted/<fileId>/<jobId>/` (`services/document-jobs/README.md`,
 * "R2 layout"). They are read one at a time, in page order, and each slice's text goes straight to an {@link ExtractedTextWriter}: only one slice
 * (at most 8 MiB, the Worker's own line cap) and one upload slab are in memory, whatever the document's length.
 *
 * The text is what `agent/extraction.ts#documentTextOf` makes of one `/extract` answer: the content, then every table as markdown under
 * "Extracted Tables", numbered over the whole document. Slices are joined by a blank line. Tables come after all the content, so a slice that
 * holds a table is read a second time; a slice without one is not.
 */
import { LunoraError } from "lunorash/server";

import { DocumentJobError, type DocumentJobFailure } from "../lib/document-job-error";
import { ExtractedTextWriter, type TextObjectStore, type WrittenText } from "../lib/extracted-text-writer";
import { readStoredText, type StorageReader } from "../lib/storage-read";

/** The Worker holds an event line to 8 MiB (`MAX_EVENT_LINE_BYTES`); a slice object is that line, with a little to spare for its framing. */
export const MAX_SLICE_BYTES = 9 * 1024 * 1024;

/**
 * The most slices one assembly reads. Each slice costs a read, a second read when it holds a table, and a delete when its job is cleaned up, so 250
 * slices stay near 750 subrequests with the upload's parts, under the 1,000 one invocation may make. The Worker cannot send more here: a PDF is
 * cut every 200 pages (100 slices at its 20,000-page limit) and, with OCR on, every 10 pages up to 2,000 pages (200 slices); a document that is not a
 * PDF is one slice. A manifest past it is not this Worker's, and fails for good rather than retrying until the job's own limit. An assembly that
 * resumes across invocations is for a Worker that sends more.
 */
export const MAX_SLICES = 250;

export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

/** Where a job writes, as `services/document-jobs/src/messages.ts#outputPrefix` does. */
export const jobOutputPrefix = (fileId: string, jobId: string): string => `extracted/${fileId}/${jobId}/`;

/** The key of the assembled text of a job: under its own prefix, so a superseded job never writes over the text a newer one saved. */
export const jobTextKey = (fileId: string, jobId: string): string => `${jobOutputPrefix(fileId, jobId)}text.txt`;

export const jobManifestKey = (fileId: string, jobId: string): string => `${jobOutputPrefix(fileId, jobId)}manifest.json`;

type AssembleStorage = StorageReader & TextObjectStore;

interface SliceRef {
    from: number;
    key: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export const readJson = async (storage: StorageReader, key: string, maxBytes: number): Promise<Record<string, unknown>> => {
    let text: string;

    try {
        text = await readStoredText(storage, key, { maxBytes });
    } catch (error) {
        // An object that is not there, or past its cap, will not change by being read again; any other error (R2 unavailable) may.
        if (error instanceof LunoraError && (error.code === "NOT_FOUND" || error.code === "PAYLOAD_TOO_LARGE")) {
            throw new DocumentJobError("failed", `${key} cannot be read: ${error.code}`, { cause: error });
        }

        throw error;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch (error) {
        throw new DocumentJobError("failed", `${key} is not JSON`, { cause: error });
    }

    if (!isRecord(parsed)) {
        throw new DocumentJobError("failed", `${key} is not an object`);
    }

    return parsed;
};

/** The manifest's slices, in page order, each a key under the job's own `slices/` prefix and nothing else. */
export const slicesOf = (manifest: Record<string, unknown>, fileId: string, jobId: string): SliceRef[] => {
    if (manifest.fileId !== fileId || manifest.jobId !== jobId || !Array.isArray(manifest.slices)) {
        throw new DocumentJobError("failed", "The manifest is not this job's");
    }

    if (manifest.slices.length > MAX_SLICES) {
        throw new DocumentJobError("failed", `The manifest lists ${String(manifest.slices.length)} slices; one assembly reads at most ${String(MAX_SLICES)}`);
    }

    const slicePrefix = `${jobOutputPrefix(fileId, jobId)}slices/`;
    // A slice read again after a restart replaces its first read: one entry per first page.
    const byFrom = new Map<number, SliceRef>();

    for (const entry of manifest.slices as unknown[]) {
        if (
            !isRecord(entry) ||
            typeof entry.key !== "string" ||
            !entry.key.startsWith(slicePrefix) ||
            typeof entry.from !== "number" ||
            !Number.isSafeInteger(entry.from)
        ) {
            throw new DocumentJobError("failed", "The manifest lists a slice that is not this job's");
        }

        byFrom.set(entry.from, { from: entry.from, key: entry.key });
    }

    return [...byFrom.values()].toSorted((a, b) => a.from - b.from);
};

/** The slice's text: its `content`, or, for a paged document in Markdown, its pages' content (a slice carries one or the other). */
export const sliceText = (slice: Record<string, unknown>): string => {
    if (typeof slice.content === "string" && slice.content !== "") {
        return slice.content;
    }

    if (!Array.isArray(slice.pages)) {
        return "";
    }

    return slice.pages
        .map((page) => (isRecord(page) && typeof page.content === "string" ? page.content : ""))
        .filter((content) => content !== "")
        .join("\n\n");
};

/** The markdown of each table of a slice, `undefined` where it has none (the numbering counts it, as `documentTextOf` does). */
const tablesOf = (slice: Record<string, unknown>): (string | undefined)[] =>
    Array.isArray(slice.tables)
        ? slice.tables.map((table) => (isRecord(table) && typeof table.markdown === "string" && table.markdown !== "" ? table.markdown : undefined))
        : [];

/**
 * Reads the job's manifest and slices and writes the text. `done` means the manifest is there; a manifest that is missing or not the job's is a
 * {@link DocumentJobError} `failed` (so is a manifest of more than {@link MAX_SLICES}), an empty result is `no_text`, a text past the object cap
 * `too_large`. Anything else (a storage error) is thrown as it is, and the caller tries again.
 */
export const assembleJobText = async (storage: AssembleStorage, fileId: string, jobId: string): Promise<WrittenText> => {
    const manifest = await readJson(storage, jobManifestKey(fileId, jobId), MAX_MANIFEST_BYTES);
    const slices = slicesOf(manifest, fileId, jobId);
    const writer = new ExtractedTextWriter(storage, jobTextKey(fileId, jobId));

    try {
        const withTables: SliceRef[] = [];

        for (const [index, ref] of slices.entries()) {
            const slice = await readJson(storage, ref.key, MAX_SLICE_BYTES);
            const text = sliceText(slice);

            if (text !== "") {
                await writer.write(index === 0 ? text : `\n\n${text}`);
            }

            if (tablesOf(slice).some((markdown) => markdown !== undefined)) {
                withTables.push(ref);
            }
        }

        let number = 0;
        let heading = false;

        for (const ref of withTables) {
            const tables = tablesOf(await readJson(storage, ref.key, MAX_SLICE_BYTES));

            for (const markdown of tables) {
                number += 1;

                if (markdown === undefined) {
                    continue;
                }

                if (!heading) {
                    await writer.write("\n\n---\n## Extracted Tables");
                    heading = true;
                }

                await writer.write(`\n\n### Table ${String(number)}\n${markdown}`);
            }
        }

        const written = await writer.finish();

        if (written.chars === 0) {
            throw new DocumentJobError("no_text", "The document job produced no text");
        }

        return written;
    } catch (error) {
        await writer.abort();

        throw error;
    }
};

/** The reason a failure of {@link assembleJobText} fails the row for good, or `undefined` for one worth trying again. */
export const permanentFailureOf = (error: unknown): DocumentJobFailure | undefined => (error instanceof DocumentJobError ? error.reason : undefined);
