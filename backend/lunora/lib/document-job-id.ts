/**
 * What `chatFiles.extractionJobId` can hold (`agent/extraction-jobs.ts`): the id of a run of the document-jobs Worker, or, once that run was given up
 * for the Worker parser, `abandoned:<id>`. The marker keeps the id, so the file's erasure can still stop a job that may be running, and it is no id
 * a message can name (`:` is not in a job id), so nothing of that job is ever applied to the row.
 */
export const ABANDONED_JOB = "abandoned:";

/** Whether the row names a run of the Worker that it still waits for (not one given up, and not none). */
export const hasLiveDocumentJob = (file: { extractionJobId?: string }): boolean =>
    file.extractionJobId !== undefined && !file.extractionJobId.startsWith(ABANDONED_JOB);

/** The marker that replaces a live job id when its run is given up. */
export const abandonedMarkerOf = (jobId: string): string => `${ABANDONED_JOB}${jobId}`;

/** The id of the run a row names, live or given up: what a cancel is sent for. `undefined` for a row that never had one. */
export const documentJobIdOf = (file: { extractionJobId?: string }): string | undefined =>
    file.extractionJobId?.startsWith(ABANDONED_JOB) === true ? file.extractionJobId.slice(ABANDONED_JOB.length) : file.extractionJobId;

/** A job id is a path segment of the Worker's container API (`^[\w-]{1,64}$`, `services/document-jobs/src/constants.ts`). */
export const JOB_ID_PATTERN = /^[\w-]{1,64}$/u;

/** A file id is a path segment of the Worker's R2 layout (`^[\w:.-]{1,128}$`, and no `..`). */
const FILE_ID_PATTERN = /^[\w:.-]{1,128}$/u;

export const isSafeFileId = (fileId: string): boolean => FILE_ID_PATTERN.test(fileId) && !fileId.includes("..");

/**
 * Whether the two ids a message names are safe to build `extracted/<fileId>/<jobId>/` from. A message comes off a queue, so its ids are checked
 * before a prefix is made of them; one that is not a pair of ids is never deleted under.
 */
export const isSafeJobPath = (fileId: string, jobId: string): boolean => isSafeFileId(fileId) && JOB_ID_PATTERN.test(jobId);
