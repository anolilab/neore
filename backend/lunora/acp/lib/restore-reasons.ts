/**
 * The words the backend ends a restore with when it, and not the computer, refuses it at the first hand-out (`devices/functions.ts#restoreRefusalNow`).
 * Fixed phrases: the read of a restore (`getRestorePlan`, `acp/checkpoints.ts`) maps each to a token the web matches, and no other text of a call's
 * `error` is ever shown.
 */
export const RESTORE_BUSY_REASON = "A turn or a commit began on this chat, so the restore did not run.";

export const RESTORE_LOCKED_REASON = "This chat was locked or removed, so the restore did not run.";
