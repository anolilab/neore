"use client";

/** Above the composer while everything, or the chat's bot, is paused: what that means and the way out. */

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { useMutation } from "@tanstack/react-query";
import { Play } from "lucide-react";
import type { FC } from "react";

import { usePauseState } from "@/features/chat/core/hooks/use-pause-state";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

export const PausedBanner: FC<{ botId?: string | null; className?: string }> = ({ botId, className }) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const { botSince, everythingSince, scope } = usePauseState(botId);
    const { isPending: isResumingAll, mutate: resumeAll } = useMutation(crpc.chat.pause_scope.setEverythingPaused.mutationOptions());
    const { isPending: isResumingBot, mutate: resumeBot } = useMutation(crpc.chat.pause_scope.setBotPaused.mutationOptions());

    if (scope === undefined) {
        return null;
    }

    const onError = () => showError(t`Could not resume. Please try again.`);

    return (
        <div className={cn("bg-muted flex flex-wrap items-center justify-between gap-3 rounded-lg px-3 py-2", className)} role="status">
            <p className="text-sm">
                {scope === "all" ? (
                    <Trans>Everything is paused. Nothing new starts until you resume.</Trans>
                ) : (
                    <Trans>This bot is paused. Nothing new starts for it until you resume.</Trans>
                )}
            </p>
            <Button
                className="gap-1.5"
                disabled={isResumingAll || isResumingBot}
                onClick={() => {
                    if (scope === "all") {
                        resumeAll({ paused: false, since: everythingSince }, { onError });
                    } else if (botId) {
                        resumeBot({ botId: botId as never, paused: false, since: botSince }, { onError });
                    }
                }}
                size="sm"
                type="button"
                variant="outline"
            >
                <Play aria-hidden="true" className="size-3" />
                <Trans>Resume</Trans>
            </Button>
        </div>
    );
};
