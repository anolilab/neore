"use client";

/**
 * The rows of the tool calls that are being written or running while a reply streams. A call without reports of its own
 * (`phase`) says which of the two it is, with the length written so far. An MCP call shows its server and the
 * progress the server reports — a bar filled to `progress / total`, or a pulsing one when it gave no total —
 * with its latest status message under it. The numbers arrive on the reply's stream (`toolProgress`
 * chunks) and a row leaves with the call's `ended` marker, when its step is saved and the call shows in the reply itself.
 */

import { useLingui } from "@lingui/react/macro";
import type { ToolProgressEntry, ToolProgressState } from "@neore/chat-ui/utils/tool-progress";
import { progressFraction } from "@neore/chat-ui/utils/tool-progress";
import { Progress, ProgressIndicator, ProgressTrack } from "@neore/ui/components/progress";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { memo, useEffect, useRef, useState } from "react";

/** A screen reader hears a changed message at most this often; a bar that ticks twice a second would drown it out. */
const ANNOUNCE_EVERY_MS = 3000;

/** `message`, but changing at most every {@link ANNOUNCE_EVERY_MS}: the newest one waits for the window to pass. */
const useAnnouncedMessage = (message: string | undefined): string | undefined => {
    // Empty at mount, so the first message is a change to a live region already on the page: screen readers
    // announce changes, not what a region holds when it appears.
    const [announced, setAnnounced] = useState<string | undefined>(undefined);
    const announcedAt = useRef(0);

    useEffect(() => {
        if (message === announced) {
            return undefined;
        }

        const timer = setTimeout(
            () => {
                announcedAt.current = Date.now();
                setAnnounced(message);
            },
            Math.max(0, announcedAt.current + ANNOUNCE_EVERY_MS - Date.now()),
        );

        return () => clearTimeout(timer);
    }, [message, announced]);

    return announced;
};

const SERVER_BADGE_CLASS = "rounded-full bg-purple-100 px-1.5 py-0.5 text-[10px] font-medium text-purple-700 dark:bg-purple-900/50 dark:text-purple-300";

/** A call that is written or runs, and reports nothing more than that. */
const ToolCallPhaseRow: FC<{ entry: ToolProgressEntry }> = memo(({ entry }) => {
    const { i18n, t } = useLingui();
    const { message, phase, progress, serverName, toolName } = entry;
    const isWriting = phase === "writing";
    const written = new Intl.NumberFormat(i18n.locale).format(progress);
    let detail = t`Running…`;

    if (isWriting) {
        detail = progress === 0 ? t`Writing the call…` : t`Writing the call… ${written} characters`;
    }

    const announced = useAnnouncedMessage(isWriting ? t`Writing a call to ${toolName}` : t`Running ${toolName}`);

    return (
        <div className="surface-raised mb-4 rounded-xl p-3" data-phase={phase} data-testid="tool-call-phase-row">
            <div className="flex items-center gap-2 text-sm font-medium text-gray-800 dark:text-gray-200">
                <CircleNotchIcon aria-hidden="true" className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                <span className="font-mono">{toolName}</span>
                {serverName !== "" && <span className={SERVER_BADGE_CLASS}>{serverName}</span>}
                <span className="text-muted-foreground ms-auto shrink-0 text-xs font-normal tabular-nums">{detail}</span>
            </div>
            {message !== undefined && <p className="text-muted-foreground mt-1 ps-6 text-xs wrap-break-word">{message}</p>}
            <span aria-live="polite" className="sr-only" role="status">
                {announced}
            </span>
        </div>
    );
});

ToolCallPhaseRow.displayName = "ToolCallPhaseRow";

const ToolProgressRow: FC<{ entry: ToolProgressEntry }> = memo(({ entry }) => {
    const { t } = useLingui();
    const fraction = progressFraction(entry);
    const announced = useAnnouncedMessage(entry.message);
    const { serverName, toolName } = entry;

    return (
        <div className="surface-raised mb-4 rounded-xl" data-testid="tool-progress-row">
            <div className="flex items-center gap-2 p-3 pb-2 text-sm font-medium text-gray-800 dark:text-gray-200">
                <CircleNotchIcon aria-hidden="true" className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                <span className="font-mono">{toolName}</span>
                {serverName !== "" && <span className={SERVER_BADGE_CLASS}>{serverName}</span>}
            </div>
            <div className="flex flex-col gap-1.5 px-3 pb-3">
                <Progress aria-label={t`Progress of ${toolName}`} value={fraction === undefined ? null : Math.round(fraction * 100)}>
                    <ProgressTrack>
                        <ProgressIndicator className="data-indeterminate:w-full data-indeterminate:animate-pulse motion-reduce:animate-none" />
                    </ProgressTrack>
                </Progress>
                <p className="text-muted-foreground min-h-4 text-xs wrap-break-word">{entry.message}</p>
                <span aria-live="polite" className="sr-only" role="status">
                    {announced}
                </span>
            </div>
        </div>
    );
});

ToolProgressRow.displayName = "ToolProgressRow";

export const ToolProgressRows: FC<{ state: ToolProgressState }> = ({ state }) => {
    if (state.length === 0) {
        return null;
    }

    return (
        <div className="mt-2">
            {state.map((entry) =>
                entry.phase === undefined ? (
                    <ToolProgressRow entry={entry} key={entry.toolCallId} />
                ) : (
                    <ToolCallPhaseRow entry={entry} key={entry.toolCallId} />
                ),
            )}
        </div>
    );
};
