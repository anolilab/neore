"use client";

/**
 * Shown under a reply whose run is waiting out a provider's rate limit: who limited it, a live countdown, and the two
 * things a person can do — end the wait now, or stop the reply. The run resumes by itself at the retry time. Everyone who
 * can see the reply sees the countdown; the two buttons are for people who may write to the thread.
 *
 * Screen readers: the ticking `m:ss` is hidden from them (it would be read every second). A polite status region holds
 * the same sentence with the time rounded up to half a minute, so it speaks when the pause starts, every thirty seconds,
 * and once more when the wait is over.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import { useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { ArrowsClockwiseIcon, SquareIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useState } from "react";

import { pauseQueueForStop, useStopErrorToast } from "@/features/chat/core/utils/owner-run-refusal";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { announcedWaitMs, formatCountdown, providerLabel } from "./rate-limit-pause";

/** The pause `getActiveStreamForThread` reports for a run waiting on a rate limit. */
export interface RateLimitPause {
    /** The person resumes the run: nothing resumes it at `retryAt`, so the notice waits for them after the reset. */
    awaitsPerson?: boolean;
    /** The person paused the reply: it is no rate limit, and it waits for them. */
    byPerson?: boolean;
    /** A paused bot's or a pause of everything: resumed there, so the reply offers only Stop. */
    byScope?: boolean;
    /** A person's pause only: which pause this is. */
    id?: string;
    /** `false`: this viewer may not resume the person's pause. */
    mayResume?: boolean;
    provider?: string;
    reason: "rate_limit";
    /** The provider gave no reset time: `retryAt` is only the default wait, so the notice does not call it a reset. */
    resetUnreported?: boolean;
    /** Epoch ms the run resumes at. */
    retryAt: number;
    status: number;
}

const TICK_MS = 1000;

/** The backend queues another resume for a pause this far past its retry time (`retryPausedRunsNow`): the first was lost. */
export const OVERDUE_MS = 30 * 1000;

/** Milliseconds until `retryAt`, re-read every second for as long as the notice is shown; negative once it has passed. */
const useRemainingMs = (retryAt: number): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => {
            setNow(Date.now());
        }, TICK_MS);

        return () => {
            clearInterval(timer);
        };
    }, []);

    return retryAt - now;
};

interface RateLimitPauseNoticeViewProps {
    /** Whether the viewer may end the wait or stop the reply (write access to the thread). Everyone sees the countdown. */
    canControl: boolean;
    className?: string;
    isRetrying: boolean;
    isStopping: boolean;
    onRetryNow: () => void;
    onStop: () => void;
    pause: RateLimitPause;
}

export const RateLimitPauseNoticeView: FC<RateLimitPauseNoticeViewProps> = ({ canControl, className, isRetrying, isStopping, onRetryNow, onStop, pause }) => {
    const { t } = useLingui();
    const remainingMs = useRemainingMs(pause.retryAt);
    const provider = providerLabel(pause.provider);
    const isWaiting = remainingMs > 0;
    // The resume that was queued for the retry time did not run: asking again queues another.
    const isOverdue = remainingMs <= -OVERDUE_MS;
    // The person resumes this run: nothing is queued for it, so after the reset it waits for them (and there is no overdue resume).
    const awaitsPerson = pause.awaitsPerson === true;
    // With no reset time from the provider there is nothing to wait for: the person may resume at once.
    const canResume = awaitsPerson ? pause.byPerson === true || pause.resetUnreported === true || !isWaiting : isWaiting || isOverdue;
    const countdown = formatCountdown(remainingMs);
    const announced = formatCountdown(announcedWaitMs(remainingMs));
    // A message sent into a reply that waits for the person is queued, not steered, and goes out after Resume. Stop pauses the queue
    // (`onStop`), so after Stop nothing sends it on its own.
    const queuedNote =
        awaitsPerson && canControl && pause.mayResume !== false ? t`A message you send here is queued, and it is sent after you resume the reply.` : undefined;

    let spoken: string;
    let shown: string;

    if (pause.byPerson === true) {
        spoken = t`Reply paused`;
        shown = spoken;
    } else if (awaitsPerson && canControl) {
        if (pause.resetUnreported === true) {
            spoken = t`Rate limited. Waiting for you to resume`;
            shown = spoken;
        } else if (isWaiting) {
            spoken = t`Rate limited. The limit resets in about ${announced}. Waiting for you to resume`;
            shown = t`Rate limited, the limit resets in ${countdown}. Waiting for you to resume`;
        } else {
            spoken = t`The limit has reset. Waiting for you to resume`;
            shown = spoken;
        }
    } else if (awaitsPerson) {
        // A viewer who cannot resume the run is told the limit's state only, not that the run waits for them.
        if (pause.resetUnreported === true) {
            spoken = t`Rate limited`;
            shown = spoken;
        } else if (isWaiting) {
            spoken = t`Rate limited. The limit resets in about ${announced}`;
            shown = t`Rate limited, the limit resets in ${countdown}`;
        } else {
            spoken = t`The limit has reset`;
            shown = spoken;
        }
    } else if (isOverdue) {
        spoken = t`The retry is taking longer than expected`;
        shown = spoken;
    } else if (!isWaiting) {
        spoken = t`Retrying now`;
        shown = spoken;
    } else if (provider) {
        spoken = t`Rate limited by ${provider}. Retrying in about ${announced}`;
        shown = t`Rate limited by ${provider}, retrying in ${countdown}`;
    } else {
        spoken = t`Rate limited. Retrying in about ${announced}`;
        shown = t`Rate limited, retrying in ${countdown}`;
    }

    // The joining punctuation is part of each message, so a locale sets its own (Japanese uses a full stop, for one).
    if (queuedNote !== undefined) {
        spoken = t`${spoken}. ${queuedNote}`;
        shown = t`${shown}. ${queuedNote}`;
    }

    return (
        <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)} data-rate-limit-pause="true">
            <span aria-live="polite" className="sr-only" role="status">
                {spoken}
            </span>
            <p aria-hidden="true" className="text-muted-foreground text-xs tabular-nums">
                {shown}
            </p>
            {canControl && (
                <div className="flex items-center gap-2">
                    {pause.mayResume !== false && pause.byScope !== true && (
                        <Button className="h-6 gap-1.5 text-xs" disabled={!canResume || isRetrying} onClick={onRetryNow} size="sm" variant="outline">
                            <ArrowsClockwiseIcon aria-hidden="true" className="size-3" />
                            {awaitsPerson ? <Trans>Resume</Trans> : <Trans>Retry now</Trans>}
                        </Button>
                    )}
                    <Button className="h-6 gap-1.5 text-xs" disabled={isStopping} onClick={onStop} size="sm" variant="ghost">
                        <SquareIcon aria-hidden="true" className="size-3" />
                        <Trans>Stop</Trans>
                    </Button>
                </div>
            )}
        </div>
    );
};

interface RateLimitPauseNoticeProps {
    className?: string;
    pause: RateLimitPause;
    /** The paused reply this notice belongs to: a manual Resume resumes only that reply, not the chat's other waits. */
    streamId?: string;
    threadId: string;
}

/** The notice wired to the thread: "Retry now" ends the wait, "Stop" is the ordinary stop of the reply; both need write access. */
export const RateLimitPauseNotice: FC<RateLimitPauseNoticeProps> = ({ className, pause, streamId, threadId }) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const { isPending: isRetrying, mutate: retryNow } = useMutation(crpc.chat.rate_limit_retry.retryRateLimitedRun.mutationOptions());
    const { isPending: isStopping, mutate: stop } = useMutation(crpc.chat.functions.abortThreadStream.mutationOptions());
    const toastStopError = useStopErrorToast();
    // The viewer's own permission on the thread; unknown until it loads, and then the buttons stay away.
    const unlockProof = useUnlockProof(threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken));
    const canControl = access?.permission === "write" || access?.permission === "admin";

    return (
        <RateLimitPauseNoticeView
            canControl={canControl}
            className={className}
            isRetrying={isRetrying}
            isStopping={isStopping}
            onRetryNow={() => {
                // The proof of the unlocked chat: a locked chat's Resume or Retry now is refused without it.
                // A manual Resume names its own reply, so the other waits on the chat keep waiting.
                const scope = pause.awaitsPerson === true && streamId !== undefined ? { streamId } : {};

                retryNow(
                    { threadId: threadId as never, unlockProof, ...scope, ...(pause.id !== undefined && { pauseId: pause.id }) },
                    { onError: () => showError(t`Could not retry. Please try again.`) },
                );
            }}
            onStop={() => {
                // Like the composer's Stop: a manual stop keeps the queued prompts, and nothing auto-sends them.
                const resumeQueue = pauseQueueForStop(threadId);

                stop(
                    { threadId: threadId as never },
                    {
                        onError: (error) => {
                            resumeQueue(error);
                            toastStopError(error);
                        },
                    },
                );
            }}
            pause={pause}
        />
    );
};
