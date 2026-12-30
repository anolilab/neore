"use client";

import { Trans, useLingui } from "@lingui/react/macro";

import type { SkipReason } from "../hooks/use-skip-reasons";
import { useSkipReasons } from "../hooks/use-skip-reasons";

/** The last recurrence slot that passed without a run, and why. `note` is the background model's own sentence, for a slot it found nothing to do in. */
const TaskSkippedSlot = ({ at, note, reason }: { at: number; note?: string | null; reason: SkipReason }) => {
    const { i18n, t } = useLingui();
    const reasons = useSkipReasons();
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
