"use client";

/**
 * Pause on a running reply. The run stops after the step it is on, so a tool call finishes; until then the control offers
 * to take the pause back. Once paused, `RateLimitPauseNotice` shows the Resume and Stop buttons.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import { useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { PauseIcon, PlayIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { usePauseState } from "@/features/chat/core/hooks/use-pause-state";
import { isOwnerRunRefusal } from "@/features/chat/core/utils/owner-run-refusal";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface RunPauseControlViewProps {
    className?: string;
    isPending: boolean;
    onCancel: () => void;
    onPause: () => void;
    requested: boolean;
}

const RunPauseControlView: FC<RunPauseControlViewProps> = ({ className, isPending, onCancel, onPause, requested }) => (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)}>
        <p className="text-muted-foreground text-xs" role="status">
            {requested ? <Trans>Pausing after the current step</Trans> : null}
        </p>
        <Button className="h-6 gap-1.5 text-xs" disabled={isPending} onClick={requested ? onCancel : onPause} size="sm" variant="ghost">
            {requested ? <PlayIcon aria-hidden="true" className="size-3" /> : <PauseIcon aria-hidden="true" className="size-3" />}
            {requested ? <Trans>Keep going</Trans> : <Trans>Pause</Trans>}
        </Button>
    </div>
);

interface RunPauseControlProps {
    botId?: string | null;
    className?: string;
    requested: boolean;
    /** The reply the control sits under: a click that lands after another took its place does nothing. */
    streamId: string;
    threadId: string;
}

export const RunPauseControl: FC<RunPauseControlProps> = ({ botId, className, requested, streamId, threadId }) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const unlockProof = useUnlockProof(threadId);
    const { scope: pausedScope } = usePauseState(botId, threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken));
    const { isPending: isPausing, mutate: pause } = useMutation(crpc.chat.run_pause.pauseRun.mutationOptions());
    const { isPending: isCancelling, mutate: cancel } = useMutation(crpc.chat.run_pause.cancelPauseRun.mutationOptions());

    // A paused bot or a pause of everything is lifted by the banner above the composer, never one reply at a time.
    if (pausedScope !== undefined || (access?.permission !== "write" && access?.permission !== "admin")) {
        return null;
    }

    const args = { streamId, threadId: threadId as never, unlockProof };
    const onError = (error: unknown) => {
        showError(isOwnerRunRefusal(error) ? t`The owner's reply is running. Only they can pause it.` : t`Could not pause the reply. Please try again.`);
    };

    return (
        <RunPauseControlView
            className={className}
            isPending={isPausing || isCancelling}
            onCancel={() => cancel(args, { onError })}
            onPause={() =>
                pause(args, {
                    onError,
                    onSuccess: ({ result }) => {
                        if (result === "unsupported") {
                            showError(t`This reply cannot be paused. You can stop it instead.`);
                        }
                    },
                })
            }
            requested={requested}
        />
    );
};
