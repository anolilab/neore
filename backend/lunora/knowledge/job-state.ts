/**
 * What a knowledge file is to one document job, as every job writer reads it (`knowledge/extraction-jobs.ts`; the table of who may write
 * in which state is above `updateFileStatus` in `knowledge/functions.ts`).
 *
 * `status` is looked at first: a row the reaper or a collection delete wrote (status only) reads `failed` or `deleting` whatever its job
 * phase, so no late message, batch or finish can bring it back.
 */
import type { Doc } from "../_generated/dataModel";
import { DELETING_STATUS } from "./file-removal";

export type KnowledgeJobState =
    | "born"
    | "clearing"
    | "deleting"
    | "failed"
    | "gone"
    | "indexed"
    | "indexing"
    /** The row never had a job: the parser's writers own it, and no job writer touches it. */
    | "none"
    /** The row names another job than the one asking. */
    | "other"
    | "reading";

export const knowledgeJobState = (row: null | Pick<Doc<"knowledgeFiles">, "ingestJobId" | "ingestProgress" | "status">, jobId: string): KnowledgeJobState => {
    if (row === null) {
        return "gone";
    }

    if (row.ingestJobId === undefined) {
        return "none";
    }

    if (row.ingestJobId !== jobId) {
        return "other";
    }

    switch (row.status) {
        case DELETING_STATUS: {
            return "deleting";
        }
        case "failed": {
            return "failed";
        }
        case "indexed": {
            return "indexed";
        }
        case "pending": {
            return "born";
        }
        default: {
            return row.ingestProgress?.phase ?? "reading";
        }
    }
};

/**
 * A file's row without what its document job keeps for itself, for every query that hands rows to a client. `ingestProgress` stays: the
 * client shows it. A job's file says so with `documentJob`; a row with no job comes back as it is.
 */
export const withoutJobFields = ({
    ingestCursor: _cursor,
    ingestFileRef: _fileRef,
    ingestJobId: jobId,
    ingestPinned: _pinned,
    ...file
}: Doc<"knowledgeFiles">): Omit<Doc<"knowledgeFiles">, "ingestCursor" | "ingestFileRef" | "ingestJobId" | "ingestPinned"> & { documentJob?: boolean } =>
    jobId === undefined ? file : { ...file, documentJob: true };
