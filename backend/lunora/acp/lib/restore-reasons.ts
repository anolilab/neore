/**
 * The words the backend ends a restore with when it, and not the computer, refuses it at the first hand-out (`devices/functions.ts#restoreRefusalNow`).
 * Fixed phrases: the read of a restore (`getRestorePlan`, `acp/checkpoints.ts`) maps each to a token the web matches, and no other text of a call's
 * `error` is ever shown.
 */
import type { AnsweredPhrase } from "./restore-result";
import { COMPUTER_RESTORE_PHRASES } from "./restore-result";

export const RESTORE_BUSY_REASON = "A turn or a commit began on this chat, so the restore did not run.";

export const RESTORE_LOCKED_REASON = "This chat was locked or removed, so the restore did not run.";

/**
 * The fixed phrase a restore that was refused or failed ends with, from the reason its call carries (already without the relay's prefix): the computer's
 * own phrase when it signed one, the backend's busy refusal as `session_running`, any other text as `failed`. The text itself is never shown.
 */
export const phraseOfRefusal = (reason: string | undefined): AnsweredPhrase | "failed" => {
    const text = reason?.trim() ?? "";

    if (text === RESTORE_BUSY_REASON) {
        return "session_running";
    }

    // A failed or refused call never says files were put back, whatever its reason reads: only a validated completed answer does (`parseRestoreOutput`).
    if (["partly_restored", "planned", "restored"].includes(text)) {
        return "failed";
    }

    return (COMPUTER_RESTORE_PHRASES as ReadonlyArray<string>).includes(text) ? (text as AnsweredPhrase) : "failed";
};
