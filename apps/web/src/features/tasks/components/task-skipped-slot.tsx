"use client";

import { Trans, useLingui } from "@lingui/react/macro";

import type { BoardTask } from "../lib/task-board";

type SkipReason = NonNullable<BoardTask["lastSkipReason"]>;

/** The last recurrence slot that passed without a run, and why. `note` is the background model's own sentence, for a slot it found nothing to do in. */
const TaskSkippedSlot = ({ at, note, reason }: { at: number; note?: string | null; reason: SkipReason }) => {
    const { i18n, t } = useLingui();
    const reasons: Record<SkipReason, string> = {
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

    const date = i18n.date(new Date(at), { dateStyle: "medium", timeStyle: "short" });
    const why = reasons[reason];

    return (
        <div>
            <dt className="text-xs font-medium">{t`Last skipped run`}</dt>
            <dd className="text-muted-foreground">
                {/* One message, so a locale can reorder the time and the reason. */}
                <Trans>
                    <time dateTime={new Date(at).toISOString()}>{date}</time> · {why}
                </Trans>
                {note && <span className="block">{note}</span>}
            </dd>
        </div>
    );
};

export default TaskSkippedSlot;
