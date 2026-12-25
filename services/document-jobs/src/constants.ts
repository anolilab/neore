/** One part the Durable Object sends to the container: well under the 100 MiB cap on a request body. */
export const PART_BYTES = 64 * 1024 * 1024;

/** The most a job may hold, from the R2 object's size: the native server's own per-job budget. */
export const MAX_JOB_BYTES = 2 * 1024 * 1024 * 1024;

/** A job that has run this long since it was accepted is failed `job_timeout`. */
export const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Progress goes to the queue at most this often. */
export const PROGRESS_INTERVAL_MS = 3000;

/** The alarm that re-drives a job its instance lost, retries an unsent final message and ends a stalled stream. */
export const WATCHDOG_SECONDS = 30;

/** The native server pings every 5 s while a job runs: a stream silent for this long is dead. */
export const STALL_MS = 120_000;

/** Interruptions in a row, with no slice in between, before a job is failed `container_failed`. */
export const MAX_ATTEMPTS = 5;

/** Tries for one part (a read of its range and the PUT). */
export const PART_TRIES = 3;

/** The longest event line, in bytes, the Durable Object holds: its isolate has 128 MB, and a line is read, stored, decoded and parsed. */
export const MAX_EVENT_LINE_BYTES = 8 * 1024 * 1024;

/** Warnings kept from one slice, and from the whole job (they go in the manifest). */
export const MAX_WARNINGS_PER_SLICE = 20;
export const MAX_WARNINGS_PER_JOB = 100;

/** Degraded and failed pages kept by number for the manifest: the counts are always complete, the list is not. */
export const MAX_PROBLEM_PAGES_PER_JOB = 500;

/** The port the native server listens on (`PORT` in the Dockerfile). */
export const CONTAINER_PORT = 8080;

/** A job id is a path segment of the container's API, so it follows the native server's rule. */
export const JOB_ID_PATTERN = /^[\w-]{1,64}$/u;

/** A file id is a path segment of the R2 layout. */
export const FILE_ID_PATTERN = /^[\w:.-]{1,128}$/u;

export const MAX_KEY_LENGTH = 1024;
