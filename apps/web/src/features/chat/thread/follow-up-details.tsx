"use client";

/**
 * What the approval card of a `scheduleFollowUp` call shows: the exact schedule, in the person's own time zone, and the exact
 * prompt that will be stored and run later with nobody present. Both come from the saved call's own input, which is what the
 * backend stores byte for byte (`chat/lib/follow-up-input.ts`), so the person approves what will run.
 */

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useScheduleLabel } from "@/features/tasks/hooks/use-schedule-label";
import { parseSchedule } from "@/features/tasks/lib/schedule-text";

export interface FollowUpInput {
    cron?: string;
    instructions: string;
    kind: "reminder" | "task";
    title: string;
    when?: string;
}

/** The saved call's input as a follow-up, or `null` when it is not one (a card never guesses). */
export const readFollowUpInput = (input: unknown): FollowUpInput | null => {
    const value = (input ?? {}) as Partial<FollowUpInput>;

    if ((value.kind !== "reminder" && value.kind !== "task") || typeof value.title !== "string" || typeof value.instructions !== "string") {
        return null;
    }

    return {
        ...(typeof value.cron === "string" && { cron: value.cron }),
        instructions: value.instructions,
        kind: value.kind,
        title: value.title,
        ...(typeof value.when === "string" && { when: value.when }),
    };
};

/** A zone name the runtime can format with, else the browser's own. */
const usableTimeZone = (zone: string | null | undefined): string => {
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (!zone) {
        return own;
    }

    try {
        return new Intl.DateTimeFormat(undefined, { timeZone: zone }).resolvedOptions().timeZone;
    } catch {
        return own;
    }
};

/** A moment in a zone, with the zone's name and offset, e.g. "Friday, December 11, 2026 at 9:00:00 AM GMT+1". */
const formatMoment = (at: number, locale: string, timeZone: string): string =>
    new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long", timeZone }).format(new Date(at));

/** The time of day a UTC schedule fires at, in the person's zone, as of today's offset; `null` when the schedule has no one fixed time. */
const localClockOfSchedule = (cron: string, locale: string, timeZone: string, now: number): string | null => {
    const parts = parseSchedule(cron);

    if (parts === null || parts.kind === "hourly") {
        return null;
    }

    const today = new Date(now);
    const instant = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), parts.hour, parts.minute);

    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone, timeZoneName: "short" }).format(new Date(instant));
};

interface FollowUpDetailsProps {
    input: unknown;
    /** Anyone but the owner sees that a follow-up waits, never its prompt. */
    isOwner: boolean;
}

const FollowUpDetails: FC<FollowUpDetailsProps> = ({ input, isOwner }) => {
    const { i18n, t } = useLingui();
    const { data: settings } = useUserSettings();
    const scheduleLabel = useScheduleLabel();
    const followUp = readFollowUpInput(input);
    // Read once, when the card first shows: the time of day of a schedule is judged by today's offset.
    const [shownAt] = useState(() => Date.now());

    if (!followUp) {
        return null;
    }

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A follow-up is waiting for the chat owner to approve.`}</p>;
    }

    const timeZone = usableTimeZone(settings?.timezone);
    const at = followUp.when === undefined ? NaN : Date.parse(followUp.when);
    const cron = followUp.cron ?? "";
    const local = followUp.kind === "task" ? localClockOfSchedule(cron, i18n.locale, timeZone, shownAt) : null;

    return (
        <dl className="mt-2 space-y-2 text-sm">
            <div>
                <dt className="text-muted-foreground text-xs">{t`Name`}</dt>
                <dd className="font-medium">{followUp.title}</dd>
            </div>
            <div>
                <dt className="text-muted-foreground text-xs">{followUp.kind === "reminder" ? t`Reminder, once, at` : t`Task, repeating`}</dt>
                <dd>
                    {followUp.kind === "reminder" ? (
                        <>
                            <span>{Number.isNaN(at) ? (followUp.when ?? "") : formatMoment(at, i18n.locale, timeZone)}</span>
                            <span className="text-muted-foreground block text-xs">{t`Your time zone: ${timeZone}`}</span>
                        </>
                    ) : (
                        <>
                            <span>{scheduleLabel(cron)}</span>
                            <span className="text-muted-foreground block text-xs">
                                {local === null ? t`Schedule (UTC): ${cron}` : t`Schedule (UTC): ${cron} — about ${local} for you today in ${timeZone}`}
                            </span>
                        </>
                    )}
                </dd>
            </div>
            <div>
                <dt className="text-muted-foreground text-xs">{t`Exactly what it will be told to do, with nobody present`}</dt>
                <dd>
                    <pre
                        className="surface-well mt-1 max-h-64 overflow-auto rounded-lg p-2 font-mono text-xs whitespace-pre-wrap"
                        data-testid="follow-up-prompt"
                    >
                        {followUp.instructions}
                    </pre>
                </dd>
            </div>
        </dl>
    );
};

export default FollowUpDetails;
