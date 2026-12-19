/**
 * What `error.data.code` carries on the errors of snapshot links (`chat/snapshots.ts`), so the web app can word each one in the person's
 * language instead of showing the server's English.
 *
 * No imports: the web app bundles this file (`@neore/backend/chat/snapshot-error-codes`).
 */
export const SNAPSHOT_ERROR_CODES = {
    /** The create lost its race for a place to other creates of the same maker more often than it may try: nothing is full, a retry can succeed. */
    busy: "SNAPSHOT_BUSY",
    notShareable: "SNAPSHOT_NOT_SHAREABLE",
    tooLong: "SNAPSHOT_TOO_LONG",
    tooMany: "SNAPSHOT_TOO_MANY",
} as const;
