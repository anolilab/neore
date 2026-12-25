/** What the `document-extractions` queue carries. One message per progress step and one for the end of a job. */
export interface ExtractionMessage {
    fileId: string;
    jobId: string;
    pagesDone: number;
    /** 0 while unknown (a document that is not a PDF has no page count until it is read). */
    pagesTotal: number;
    /** Set on `failed`: a code from the native server (`too_many_pages`, `no_text`, ...) or the Worker's own (`too_large`, `cancelled`, ...). */
    reason?: string;
    type: "done" | "failed" | "progress";
}

export type JobState = "cancelled" | "done" | "failed" | "queued" | "running";

/** What a JSON value of an unknown shape is read as: its keys are checked where they are used. */
export interface JsonObject {
    [key: string]: unknown;
}

export const isTerminal = (state: JobState): boolean => ["cancelled", "done", "failed"].includes(state);

export interface JobSpec {
    fileId: string;
    format: "markdown" | "plain";
    jobId: string;
    key: string;
    mime: string;
    ocr: boolean;
}

/** The job's record, kept in its Durable Object's storage. */
export interface JobRecord extends JobSpec {
    /** Interruptions since the last slice. Internal. */
    attempts: number;
    /** Whether a container was ever asked for anything: a job refused before any transfer starts none, and cleanup must not. */
    containerUsed: boolean;
    /** Whether the final message reached the queue. Internal: the alarm sends it again until it has. */
    notified: boolean;
    /** The last page of the last stored slice. */
    pagesDone: number;
    /** 0 while unknown. */
    pagesTotal: number;
    reason?: string;
    slicesDone: number;
    startedAt: number;
    state: JobState;
    updatedAt: number;
}

/** What `GET /jobs/:id` answers. */
export type JobStatus = Omit<JobRecord, "attempts" | "containerUsed" | "notified">;

/** What became of the pages of a PDF or an image, as the native server counts them. */
export interface PageOutcomeCounts {
    /** Text was read, but not well: an OCR failure another route recovered, or many words the recognition was unsure of. */
    degraded: number;
    /** No text, and nothing went wrong. */
    empty: number;
    /** No text because reading failed, or xberg dropped the page without a word. */
    failed: number;
    succeeded: number;
}

/** A page that is `degraded` or `failed`, with the server's fixed reason (`ocr_failed`, `dropped`, `doubtful_words`, ...). */
export interface ProblemPage {
    outcome: "degraded" | "failed";
    page: number;
    reason: string;
}

export interface SliceEntry {
    chars: number;
    from: number;
    key: string;
    /** Absent when the server sent none (an older one, or a document that is not paged). */
    outcomes?: PageOutcomeCounts;
    to: number;
    warnings: { message: string; source: string }[];
}

export interface Manifest {
    completedAt: number;
    fileId: string;
    format: JobSpec["format"];
    jobId: string;
    mime: string;
    ocr: boolean;
    /** The slices' page outcomes added up; absent when no slice reported any. */
    pageOutcomes?: PageOutcomeCounts;
    pagesDone: number;
    pagesTotal: number;
    /** The pages that are `degraded` or `failed`, in page order, at most `MAX_PROBLEM_PAGES_PER_JOB`. */
    problemPages?: ProblemPage[];
    slices: { chars: number; from: number; key: string; to: number }[];
    totalChars: number;
    warnings: { message: string; source: string }[];
}

/** Where a job writes: per file and per job, so two jobs on one file never overwrite each other. */
export const outputPrefix = (fileId: string, jobId: string): string => `extracted/${fileId}/${jobId}/`;
export const sliceKey = (fileId: string, jobId: string, from: number, to: number): string => `${outputPrefix(fileId, jobId)}slices/${from}-${to}.json`;
export const manifestKey = (fileId: string, jobId: string): string => `${outputPrefix(fileId, jobId)}manifest.json`;
