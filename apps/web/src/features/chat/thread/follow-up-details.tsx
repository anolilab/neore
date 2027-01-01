"use client";

/**
 * What the approval card of a `scheduleFollowUp` call shows: the exact schedule, in the person's own time zone, and the exact
 * prompt that will be stored and run later with nobody present. Both come from the saved call's own input, which is what the
 * backend stores byte for byte (`chat/lib/follow-up-input.ts`), so the person approves what will run.
 */

import { useLingui } from "@lingui/react/macro";
import type { FollowUpInput } from "@neore/backend/follow-up-input";
import { parseFollowUpInstant } from "@neore/backend/follow-up-time";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import { useScheduleLabel } from "@/features/tasks/hooks/use-schedule-label";

import { RequestTextBox } from "../requests/request-box";
import { spelled, UnseenText } from "../requests/unseen-text";
import { formatMoment } from "./follow-up-schedule";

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
        ...(typeof value.timezone === "string" && { timezone: value.timezone }),
        title: value.title,
        ...(typeof value.when === "string" && { when: value.when }),
    };
};

interface FollowUpDetailsProps {
    followUp: FollowUpInput;
    /** Anyone but the owner sees that a follow-up waits, never its prompt. */
    isOwner: boolean;
    /** The next run of a recurring task, from the schedule's own code; `null` for a reminder, or a schedule that cannot be computed. */
    nextRun: number | null;
    /** The settings that hold the person's zone failed to load: what went wrong, and how to ask again. `null` while they load or once they have. */
    settingsError: { message: string; retry: () => void } | null;
    /** The person's zone once their settings have loaded; `null` while they have not, when no time is shown in a guessed zone. */
    timeZone: string | null;
    /** A reminder's time is under the minimum lead the creating write accepts: Approve is withheld, and the card says why. */
    tooClose: boolean;
    /** The schedule or time could not be worked out: Approve is withheld, and the card says why. */
    unreadable: boolean;
}

const FollowUpDetails: FC<FollowUpDetailsProps> = ({ followUp, isOwner, nextRun, settingsError, timeZone, tooClose, unreadable }) => {
    const { i18n, t } = useLingui();
    const scheduleLabel = useScheduleLabel();

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A follow-up is waiting for the chat owner to approve.`}</p>;
    }

    // The instant the creating write stores (the shared parser rounds to the second), not what a plain date parse reads.
    const at = followUp.when === undefined ? undefined : parseFollowUpInstant(followUp.when);
    const cronText = followUp.cron ?? "";
    // The schedule as the agent wrote it is shown beside the label made from it: spelled, for the label falls back to it.
    const cron = spelled(cronText, "prose");
    const scheduleZone = spelled(followUp.timezone ?? "UTC", "prose");
    const waitingForZone = settingsError === null ? t`Loading your time zone…` : t`Your time zone is not known yet.`;
    let reminderMoment = followUp.when ?? "";

    if (timeZone === null) {
        reminderMoment = waitingForZone;
    } else if (at !== undefined) {
        reminderMoment = formatMoment(at, i18n.locale, timeZone);
    }

    const nextRunText = nextRun !== null && timeZone !== null ? formatMoment(nextRun, i18n.locale, timeZone) : "";

    return (
        <>
            {settingsError !== null && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-sm" role="alert">
                    <span className="text-destructive">{t`Your settings could not be loaded, so the time cannot be shown in your time zone: ${settingsError.message}`}</span>
                    <Button onClick={settingsError.retry} size="sm" type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {tooClose && (
                <p className="text-destructive mt-2 text-sm" role="alert">
                    {t`This reminder's time is too close to set up now. Deny it and ask for a new time.`}
                </p>
            )}
            {unreadable && (
                <p className="text-destructive mt-2 text-sm" role="alert">
                    {t`This schedule's next run could not be worked out, so it cannot be approved here. Deny it and ask for a different schedule.`}
                </p>
            )}
            <dl className="mt-2 space-y-2 text-sm">
                <div>
                    <dt className="text-muted-foreground text-xs">{t`Name`}</dt>
                    <dd className="font-medium">
                        <UnseenText kind="prose" text={followUp.title} />
                    </dd>
                </div>
                <div>
                    <dt className="text-muted-foreground text-xs">{followUp.kind === "reminder" ? t`Reminder, once, at` : t`Task, repeating`}</dt>
                    <dd>
                        {followUp.kind === "reminder" ? (
                            <>
                                <span>
                                    <UnseenText kind="prose" text={reminderMoment} />
                                </span>
                                {timeZone !== null && <span className="text-muted-foreground block text-xs">{t`Your time zone: ${timeZone}`}</span>}
                            </>
                        ) : (
                            <>
                                <span>
                                    <UnseenText kind="prose" text={scheduleLabel(cronText, followUp.timezone)} />
                                </span>
                                <span className="text-muted-foreground block text-xs">{t`Schedule (${scheduleZone}): ${cron}`}</span>
                                {nextRun !== null && (
                                    <span className="block text-xs">{timeZone === null ? waitingForZone : t`Next run for you: ${nextRunText}`}</span>
                                )}
                            </>
                        )}
                    </dd>
                </div>
                <div>
                    <dt className="text-muted-foreground text-xs">{t`Exactly what it will be told to do, with nobody present`}</dt>
                    <dd>
                        <RequestTextBox
                            aria-label={t`Exactly what it will be told to do, with nobody present`}
                            className="surface-well max-h-64"
                            data-testid="follow-up-prompt"
                            text={followUp.instructions}
                        >
                            <UnseenText kind="prose" text={followUp.instructions} />
                        </RequestTextBox>
                    </dd>
                </div>
            </dl>
        </>
    );
};

export default FollowUpDetails;
