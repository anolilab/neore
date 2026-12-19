/**
 * Which notification rows are not pushed once they are read. A row's `dedupeKey` prefix names its stream: a row whose
 * subject was dealt with elsewhere (a permission request answered on the computer) is marked read by that prefix
 * (`mark-read.ts`), and a push still queued for it is then no longer worth sending. Every other row is pushed as before,
 * read or not. The policy lives here so the modules that write such rows depend on notifications, not the reverse.
 */
import type { Doc } from "../_generated/dataModel";

/** Every host-run thread's permission row has a `dedupeKey` that starts with this (`acp/lib/permission-alert.ts`). */
export const HOST_PERMISSION_KEY_PREFIX = "host_permission:";

const SUPPRESSED_WHEN_READ_PREFIXES: ReadonlyArray<string> = [HOST_PERMISSION_KEY_PREFIX];

/** `true` for a read row whose key says a read row is not pushed. */
export const isSupersededByRead = (row: Pick<Doc<"notifications">, "dedupeKey" | "readAt">): boolean =>
    row.readAt !== undefined && SUPPRESSED_WHEN_READ_PREFIXES.some((prefix) => row.dedupeKey?.startsWith(prefix) === true);
