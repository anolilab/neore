import { FILE_ID_PATTERN, JOB_ID_PATTERN, MAX_KEY_LENGTH } from "./constants";
import type { JobSpec, JsonObject } from "./messages";

// The backend names a chat file `agent-files/<sha256>/<uuid>` (and, for rows from before that, `agent-files/<sha256>`):
// `backend/lunora/lib/chat-file-key.ts`. A knowledge file is `knowledge/<userId>/<id>`. Nothing else is read, so a caller cannot
// make this Worker read `extracted/`, another purpose's uploads, or anything else in the bucket.
const STORED_FILE_KEY = /^agent-files\/[\da-f]{64}(?:\/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/u;
const KNOWLEDGE_KEY = /^knowledge\/([\w-]{1,64})\/[\w-]{1,64}$/u;
const KNOWLEDGE_FILE_ID = /^knowledge:([\w-]{1,64}):[\w-]{1,64}$/u;
const KNOWLEDGE_FILE_ID_PREFIX = /^knowledge:/u;

const MIME_PATTERN = /^[\w!#$&+.^-]+\/[\w!#$&+.^-]+$/u;

/** A knowledge key goes with a `knowledge:` file id of the same user, and a `knowledge:` file id with a knowledge key only. */
const isBound = (key: string, fileId: string): boolean => {
    const owner = KNOWLEDGE_KEY.exec(key)?.[1];

    return owner === undefined ? !KNOWLEDGE_FILE_ID_PREFIX.test(fileId) : KNOWLEDGE_FILE_ID.exec(fileId)?.[1] === owner;
};

/** The `POST /jobs` body, or why it is refused. The ids become path segments, so their pattern is the whole check. */
export const parseJobSpec = (body: unknown): { error: string; ok: false } | { ok: true; spec: JobSpec } => {
    if (typeof body !== "object" || body === null) {
        return { error: "A JSON object is expected", ok: false };
    }

    const { fileId, format, jobId, key, mime, ocr } = body as JsonObject;

    if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
        return { error: "jobId is 1 to 64 letters, digits, - or _", ok: false };
    }

    if (typeof fileId !== "string" || !FILE_ID_PATTERN.test(fileId) || fileId.includes("..")) {
        return { error: "fileId is 1 to 128 letters, digits, : . - or _", ok: false };
    }

    if (typeof key !== "string" || key.length > MAX_KEY_LENGTH || !(STORED_FILE_KEY.test(key) || KNOWLEDGE_KEY.test(key))) {
        return { error: "key is the R2 key of a stored file (agent-files/<sha256>/<uuid> or knowledge/<userId>/<id>)", ok: false };
    }

    if (!isBound(key, fileId)) {
        return { error: "a knowledge key takes fileId knowledge:<same userId>:<knowledgeFileId>, and no other key takes a knowledge: fileId", ok: false };
    }

    if (typeof mime !== "string" || !MIME_PATTERN.test(mime) || mime.length > 255) {
        return { error: "mime is a media type", ok: false };
    }

    if (format !== "plain" && format !== "markdown") {
        return { error: "format is plain or markdown", ok: false };
    }

    if (typeof ocr !== "boolean") {
        return { error: "ocr is true or false", ok: false };
    }

    return { ok: true, spec: { fileId, format, jobId, key, mime, ocr } };
};
