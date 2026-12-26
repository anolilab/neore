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
