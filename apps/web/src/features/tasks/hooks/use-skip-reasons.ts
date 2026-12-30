import { useLingui } from "@lingui/react/macro";

import type { BoardTask } from "../lib/task-board";

export type SkipReason = NonNullable<BoardTask["lastSkipReason"]>;

/** Why a slot of a task passed without a run. */
export const useSkipReasons = (): Record<SkipReason, string> => {
    const { t } = useLingui();

    return {
        account_closed: t`skipped: your account was suspended`,
        awaiting_review: t`skipped: waiting for your review`,
        blocked: t`skipped: waiting on its dependencies`,
        check_edited: t`skipped: the task was edited while it was being checked`,
        check_failed: t`skipped: its sources could not be checked, it looks again at the next run`,
        computer_busy: t`skipped: the computer already had as many runs at work as it takes`,
        computer_day_full: t`skipped: the computer had started as many runs as it takes in one day`,
        computer_late: t`skipped: the computer could not start the agent in time`,
        computer_limited: t`skipped: the computer may only be used in some projects`,
        computer_no_room: t`skipped: the folder has no room for another worktree`,
        computer_not_approved: t`skipped: the agent is not approved for the folder any more`,
        computer_offline: t`skipped: the computer was off or not connected`,
        computer_outdated: t`skipped: the Neore app on the computer is too old`,
        computer_removed: t`skipped: the computer was removed`,
        computer_switch_off: t`skipped: “May be started without me” is off on the computer`,
        computer_worktrees_off: t`skipped: worktrees are off for the folder`,
        nothing_new: t`skipped: nothing new in what it checks first`,
        nothing_to_do: t`skipped: a change it had nothing to do for`,
        paused: t`skipped: paused`,
        still_running: t`skipped: still running`,
    };
};
