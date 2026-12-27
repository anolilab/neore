import { useLingui } from "@lingui/react/macro";
import type { SnoozeColumns, SnoozeWake } from "@neore/client-runtime";
import { isSnoozedWithoutEnd } from "@neore/client-runtime";
import { AlarmIcon, GitPullRequestIcon } from "@phosphor-icons/react";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";

/** What ends the chat's snooze: its time, its owner, or a change of its pull request. */
export const SnoozeLabel = ({ snoozedUntil, snoozePullRequestSince }: SnoozeColumns) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    const when = new Date(snoozedUntil ?? 0).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    const timed = isSnoozedWithoutEnd(snoozedUntil) ? t`Snoozed until you wake it` : t`Snoozed until ${when}`;

    return (
        <span className="inline-flex shrink-0 items-center gap-1">
            <AlarmIcon aria-hidden="true" className="size-3" />
            {snoozePullRequestSince === undefined ? timed : t`Until its ${requestNoun} changes`}
        </span>
    );
};

/** Why a chat came back by itself: the pull request, and what happened to it. Gone once the owner has opened the chat. */
export const SnoozeWakeMark = ({ number, reason, repository }: SnoozeWake) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    // A locked chat's row does not say which one it was.
    const subject = number === undefined ? requestNoun : `#${String(number)}`;
    const words: Record<SnoozeWake["reason"], string> = {
        checks_failed: t`${subject}: checks failed`,
        checks_passed: t`${subject}: checks passed`,
        closed: t`${subject}: closed`,
        comment: t`${subject}: new comment`,
        commit: t`${subject}: new commit`,
        conflict: t`${subject}: conflict with its base branch`,
        merged: t`${subject}: merged`,
        review: t`${subject}: new review`,
        unreadable: t`${subject}: can no longer be read`,
        updated: t`${subject}: changed`,
    };

    return (
        <span className="text-foreground inline-flex shrink-0 items-center gap-1" title={repository}>
            <GitPullRequestIcon aria-hidden="true" className="size-3" />
            <span className="sr-only">{t`Back from its snooze.`} </span>
            {words[reason]}
        </span>
    );
};
