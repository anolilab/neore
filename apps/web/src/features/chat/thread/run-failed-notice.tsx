"use client";

/**
 * The last run of an image or video chat failed, or the server refused it after saving its prompt and left a failed reply: the reason, and Retry.
 * Shown from the STORED reply, so it is a status (read once, not announced again each time the chat opens); the chat's own error banner, which
 * is the live alert, takes over when it shows the same failure (the caller hides this then).
 */
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

interface RunFailedNoticeProps {
    /** The reason the reply carries; empty when it carries none. */
    error: string;
    isImage: boolean;
    /** Absent where the chat has no composer to retry from (a split pane that does not own it): no button. */
    onRetry?: () => void;
}

const RunFailedNotice: FC<RunFailedNoticeProps> = ({ error, isImage, onRetry }) => {
    const { t } = useLingui();

    return (
        <div
            className="border-destructive/30 bg-destructive/5 mb-2 flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5"
            data-testid="run-failed"
            role="status"
        >
            <div className="min-w-0 text-sm">
                <p className="font-medium">{isImage ? t`Image generation failed` : t`Generation failed`}</p>
                {error && <p className="text-muted-foreground break-words">{error}</p>}
            </div>
            {onRetry && (
                <Button className="any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11" onClick={onRetry} size="sm" variant="outline">
                    {t`Retry`}
                </Button>
            )}
        </div>
    );
};

RunFailedNotice.displayName = "RunFailedNotice";

export default RunFailedNotice;
