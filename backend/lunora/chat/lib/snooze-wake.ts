import type { Infer } from "lunorash/server";

import type { vSnoozeWakeReason } from "../snooze-validators";

/** Why a snooze that waited for a pull request ended (`chat/snooze-validators.ts`). `updated`: something changed before the first look, which could not name it. */
export type SnoozeWakeReason = Infer<typeof vSnoozeWakeReason>;

/** The columns of a snooze, as a wake leaves them: awake, and marked with why when a pull request ended it. */
export const wokenThreadFields = (
    thread: { snoozeChosenAt?: number },
    wake: { number: number; reason: SnoozeWakeReason; repository: string } | undefined,
    now: number,
) => {
    return {
        // The server's now, or just past the stored stamp when a client clock put that ahead: a choice made before the wake cannot undo it.
        snoozeChosenAt: Math.max(now, (thread.snoozeChosenAt ?? 0) + 1),
        snoozedUntil: undefined,
        snoozePullRequestSince: undefined,
        ...(wake !== undefined && { snoozeWake: { at: now, ...wake } }),
    };
};
