/**
 * What `error.data.code` carries on the errors of snapshot links (`chat/snapshots.ts`), so the web app can word each one in the person's
 * language instead of showing the server's English.
 *
 * No imports: the web app bundles this file (`@neore/backend/chat/snapshot-error-codes`).
 */
export const SNAPSHOT_ERROR_CODES = {
    notShareable: "SNAPSHOT_NOT_SHAREABLE",
    tooLong: "SNAPSHOT_TOO_LONG",
    tooMany: "SNAPSHOT_TOO_MANY",
} as const;
