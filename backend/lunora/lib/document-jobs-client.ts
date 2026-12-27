/**
 * The backend's client of the document-jobs Worker (`services/document-jobs`): `POST /jobs`, `GET /jobs/:id`, `DELETE /jobs/:id`, over the
 * service binding. Every call carries the shared secret in `x-internal-secret`; a client is never made without one, so an empty header is never
 * sent. Nothing here throws on a bad answer: a caller reads the outcome and chooses (`agent/extraction.ts` falls back to the Worker parser).
 */
import { isSafeFileId } from "./document-job-id";
import { FETCH_TIMEOUT_MS, fetchWithDeadline } from "./fetch-timeout";
import { SERVICE_ORIGIN, type ServiceFetch } from "./services";

/** The same rules as the Worker's own (`services/document-jobs/src/validate.ts`), so a file it would refuse is never submitted. `document-jobs-client.test.ts` pins them together. */
const STORED_FILE_KEY = /^agent-files\/[\da-f]{64}(?:\/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/u;
const KNOWLEDGE_KEY = /^knowledge\/([\w-]{1,64})\/[\w-]{1,64}$/u;
const KNOWLEDGE_FILE_ID = /^knowledge:([\w-]{1,64}):[\w-]{1,64}$/u;
const KNOWLEDGE_FILE_ID_PREFIX = /^knowledge:/u;
const MIME_PATTERN = /^[\w!#$&+.^-]+\/[\w!#$&+.^-]+$/u;

/** A knowledge key goes with a `knowledge:` file id of the same user; a chat file key with any other file id. */
const isBoundKey = (key: string, fileId: string): boolean => {
    const owner = KNOWLEDGE_KEY.exec(key)?.[1];

    return owner === undefined ? STORED_FILE_KEY.test(key) && !KNOWLEDGE_FILE_ID_PREFIX.test(fileId) : KNOWLEDGE_FILE_ID.exec(fileId)?.[1] === owner;
};

/** Whether the Worker would accept this stored file (its key, file id and media type) as a job. */
export const isSubmittableDocument = ({ fileId, key, mime }: Pick<DocumentJobSpec, "fileId" | "key" | "mime">): boolean =>
    isSafeFileId(fileId) && isBoundKey(key, fileId) && mime.length <= 255 && MIME_PATTERN.test(mime);

/** A fresh job id: random, so no one can name another file's job. */
export const newDocumentJobId = (): string => crypto.randomUUID();

export interface DocumentJobSpec {
    fileId: string;
    format: "markdown" | "plain";
    jobId: string;
    key: string;
    mime: string;
    ocr: boolean;
}

export type DocumentJobState = "cancelled" | "done" | "failed" | "queued" | "running";

/** What `GET /jobs/:id` and `POST /jobs` answer, as far as the backend reads it. */
export interface DocumentJobStatus {
    fileId: string;
    jobId: string;
    pagesDone: number;
    pagesTotal: number;
    reason?: string;
    state: DocumentJobState;
}

const STATES: ReadonlySet<string> = new Set(["cancelled", "done", "failed", "queued", "running"]);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The status in an answer body, or `undefined` for a shape this does not know. */
export const parseDocumentJobStatus = (body: unknown): DocumentJobStatus | undefined => {
    if (typeof body !== "object" || body === null) {
        return undefined;
    }

    const { fileId, jobId, pagesDone, pagesTotal, reason, state } = body as Record<string, unknown>;

    if (
        typeof fileId !== "string" ||
        typeof jobId !== "string" ||
        typeof state !== "string" ||
        !STATES.has(state) ||
        !isCount(pagesDone) ||
        !isCount(pagesTotal)
    ) {
        return undefined;
    }

    return { fileId, jobId, pagesDone, pagesTotal, state: state as DocumentJobState, ...(typeof reason === "string" && { reason }) };
};

/** `rejected`: the Worker refused this request (a bad body, the secret, a job id that is another file's); another try would be refused too. `unavailable`: no answer, or a server error. */
export type SubmitOutcome = { ok: true; status: DocumentJobStatus } | { kind: "rejected" | "unavailable"; ok: false; status?: number };

export type StatusOutcome = { kind: "not_found" | "unavailable"; ok: false } | { ok: true; status: DocumentJobStatus };

export interface DocumentJobsClient {
    /** Cancels the job; `true` when the Worker answered (a job it never knew counts), `false` when it could not be reached. */
    cancel: (jobId: string) => Promise<boolean>;
    status: (jobId: string) => Promise<StatusOutcome>;
    submit: (spec: DocumentJobSpec) => Promise<SubmitOutcome>;
}

const readJson = async (response: Response): Promise<unknown> => {
    try {
        return await response.json();
    } catch {
        return undefined;
    }
};

export const createDocumentJobsClient = (via: ServiceFetch, secret: string): DocumentJobsClient => {
    if (secret === "") {
        throw new Error("The document-jobs secret is empty: the Worker refuses every call without it");
    }

    const headers = { "x-internal-secret": secret };
    const call = async (path: string, init: RequestInit): Promise<Response> =>
        await fetchWithDeadline(`${SERVICE_ORIGIN.documentJobs}${path}`, {
            ...init,
            headers: { ...headers, ...init.headers },
            timeoutMs: FETCH_TIMEOUT_MS,
            via,
        });

    return {
        cancel: async (jobId) => {
            try {
                const response = await call(`/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });

                await response.body?.cancel();

                return response.ok || response.status === 404;
            } catch {
                return false;
            }
        },
        status: async (jobId) => {
            try {
                const response = await call(`/jobs/${encodeURIComponent(jobId)}`, { method: "GET" });

                if (response.status === 404) {
                    await response.body?.cancel();

                    return { kind: "not_found", ok: false };
                }

                const status = response.ok ? parseDocumentJobStatus(await readJson(response)) : undefined;

                if (!response.ok) {
                    await response.body?.cancel();
                }

                return status ? { ok: true, status } : { kind: "unavailable", ok: false };
            } catch {
                return { kind: "unavailable", ok: false };
            }
        },
        submit: async (spec) => {
            try {
                const response = await call("/jobs", { body: JSON.stringify(spec), headers: { "content-type": "application/json" }, method: "POST" });

                if (response.status === 200 || response.status === 202) {
                    const status = parseDocumentJobStatus(await readJson(response));

                    return status ? { ok: true, status } : { kind: "unavailable", ok: false, status: response.status };
                }

                await response.body?.cancel();

                // A 4xx other than a timeout or a rate limit is the Worker saying no to this request; 5xx, 408 and 429 may pass.
                const rejected = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;

                return { kind: rejected ? "rejected" : "unavailable", ok: false, status: response.status };
            } catch {
                return { kind: "unavailable", ok: false };
            }
        },
    };
};
