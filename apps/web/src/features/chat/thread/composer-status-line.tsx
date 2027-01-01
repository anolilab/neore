"use client";

import { useLingui } from "@lingui/react/macro";
import { HourglassIcon, RobotIcon, TargetIcon, UserIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useChatIsStreaming } from "@/features/chat/core/context/chat-context";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import usePinnedGoalShown from "@/features/chat/goal/use-pinned-goal-shown";

import ComposerChip from "./composer-chip";
import { useBotThread } from "./composer-model-selector";
import { RunByText, useOtherPerson } from "./message-author";

interface ComposerStatusLineProps {
    /** The text mode: a goal applies to text messages only. */
    textMode: boolean;
}

/**
 * What applies to the next message or the running reply and no control in the strip shows, as a row of small chips above the
 * input. It renders nothing when no chip applies. It is a plain labelled group, not a live region.
 */
const ComposerStatusLine: FC<ComposerStatusLineProps> = ({ textMode }) => {
    const { t } = useLingui();
    // A local model runs one plain turn, and the send never applies a pinned goal to it. The chat's own model, as the send reads
    // it: a thread keeps its model while the picker can still hold another chat's.
    const { isLocalModel: isLocal, localWait, startedBy } = useChatIsStreaming();
    const pinned = usePinnedGoalShown();
    const attachmentsOnly = useChatUIStore((state) => state.composerText.trim() === "" && state.composerAttachments.length > 0);
    const { isBotThread } = useBotThread();

    // Whose account a reply now running is on, when a third person started it: beside the stop button, so whoever may press it knows whose reply it ends.
    const runBy = useOtherPerson(startedBy);

    // A send with attachments and no text carries no goal (`goalForMessage`), so the chip leaves then; an empty draft keeps it,
    // since the goal is what the next message will run.
    const goal = textMode && pinned && !attachmentsOnly && !isLocal;

    if (!goal && !isBotThread && !localWait && runBy === undefined) {
        return null;
    }

    return (
        <div aria-label={t`Composer status`} className="flex flex-wrap items-center gap-1.5" role="group">
            {localWait && (
                // Announced: nothing else on screen says why no answer comes.
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- the whole line is returned only while it has a chip, so the region cannot be mounted before its text
                <span role="status">
                    <ComposerChip>
                        <HourglassIcon aria-hidden="true" className="size-3 shrink-0" />
                        {"position" in localWait
                            ? t`Waiting for your model server, place ${localWait.position} in line`
                            : t`Waiting for ${localWait.serverDown} to come back`}
                    </ComposerChip>
                </span>
            )}
            {runBy !== undefined && (
                <ComposerChip className="h-auto min-h-[22px] min-w-0 py-0.5">
                    <UserIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span className="min-w-0">
                        <RunByText userId={runBy} />
                    </span>
                </ComposerChip>
            )}
            {goal && (
                <ComposerChip>
                    <TargetIcon aria-hidden="true" className="size-3 shrink-0" />
                    {t`A goal is pinned: run until done`}
                </ComposerChip>
            )}
            {isBotThread && (
                <ComposerChip>
                    <RobotIcon aria-hidden="true" className="size-3 shrink-0" />
                    {t`The bot sets the model for this chat.`}
                </ComposerChip>
            )}
        </div>
    );
};

export default ComposerStatusLine;
