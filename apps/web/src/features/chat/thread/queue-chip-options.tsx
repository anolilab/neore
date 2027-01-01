"use client";

/**
 * The model and search mode of a queued message, picked in its chip's editor with the composer's own controls.
 *
 * The picks are written to the open edit's draft only (`queue-edit-store.ts`), never to the thread or the composer's store:
 * `ComposerModelSelector`'s `changeModel` would switch the thread's agent and change the composer's next draft. Save hands
 * them to the queued message, and its send carries them alone (`SendMessageOptions`).
 */

import { useLingui } from "@lingui/react/macro";
import { enabledModelOf, staticUnsupportedModels } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import cn from "@neore/ui/utils/cn";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId } from "react";

import { ModelPickerButton } from "@/components/model-picker";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { selectSearchMode, useModelStore } from "@/features/chat/core/stores/model-store";
import type { QueuedOverrides } from "@/features/chat/core/utils/prompt-queue";
import { showError } from "@/lib/toast";
import { TOUCH_TARGET } from "@/lib/touch-target";

import ComposerSearchMode from "./composer-search-mode";
import useQueuedModelChoice from "./use-queued-model-choice";
import useQueuedSkillControls from "./use-queued-skill-controls";

interface QueueChipOptionsProps extends QueuedOverrides {
    /** The text being edited: a skill it invokes takes over the model and search mode. */
    draft: string;
    /** Both picks replace what the edit had, so each change names the other as it stands. */
    onChange: (overrides: QueuedOverrides) => void;
}

/** The pickers themselves: rendered only where a queued message may carry its own picks, so the skill lookup is made only then. */
const QueueChipPickers: FC<QueueChipOptionsProps> = ({ draft, model, onChange, searchMode }) => {
    const { t } = useLingui();
    const { model: chatModel } = useChatThread();
    const composerSearchMode = useModelStore(selectSearchMode);
    // An invoked skill runs on its own preferred model and search mode, whatever was picked here (`chat/execute.ts`).
    const skill = useQueuedSkillControls(draft);
    const noticeId = useId();
    const unknown = skill.state === "loading" || skill.state === "failed";
    const modelLocked = unknown || skill.modelId !== undefined;
    const searchLocked = unknown || skill.searchMode;

    // A model that cannot call tools gets none of a search mode's tools, so Chat is the only mode it can run. The model that
    // runs is the skill's, when it sets one.
    const withoutTools = staticUnsupportedModels.has(skill.modelId ?? model ?? chatModel);
    let skillNotice: string | undefined;

    if (skill.state === "loading") {
        skillNotice = t`Checking which settings this skill sets.`;
    } else if (skill.state === "failed") {
        skillNotice = t`Could not read this skill's settings.`;
    } else if (skill.modelId !== undefined && skill.searchMode) {
        skillNotice = t`This skill sets the model and search mode.`;
    } else if (skill.modelId !== undefined) {
        skillNotice = t`This skill sets the model.`;
    } else if (skill.searchMode) {
        skillNotice = t`This skill sets the search mode.`;
    }

    return (
        <div className="flex shrink-0 items-center gap-1">
            <ModelPickerButton
                className="hover:bg-surface-row-hover text-foreground h-6 max-w-[160px] rounded-lg bg-transparent"
                disabled={modelLocked}
                modelId={model ?? chatModel}
                onSelect={(picked) => {
                    // A queued message is a text turn: the composer's mode is not this message's to change.
                    if (enabledModelOf(picked, { mode: "text" }) === undefined) {
                        showError(t`Pick a text model for a queued message.`);

                        return;
                    }

                    // An explicit pick is kept even when it names the chat's model: the reset button below is what follows the chat again.
                    onChange({ model: picked, searchMode: staticUnsupportedModels.has(picked) ? "chat" : searchMode });
                }}
                singleOnly
                size="sm"
                textOnly
                triggerProps={modelLocked && skillNotice !== undefined ? { "aria-describedby": noticeId } : undefined}
                variant="ghost"
            />
            <ComposerSearchMode
                describedBy={searchLocked && skillNotice !== undefined ? noticeId : undefined}
                disabled={withoutTools || searchLocked}
                mode={withoutTools ? "chat" : (searchMode ?? composerSearchMode)}
                onModeChange={(picked) => {
                    onChange({ model, searchMode: picked });
                }}
            />
            <StatusMessage as="span" className="text-muted-foreground text-xs" id={noticeId}>
                {skillNotice}
            </StatusMessage>
            {skill.state === "failed" && (
                <Button className="h-6 px-2 text-xs" onClick={skill.retry} size="sm" type="button" variant="ghost">
                    {t`Try again`}
                </Button>
            )}
            {(model !== undefined || searchMode !== undefined) && (
                <Button
                    aria-label={t`Follow the chat's model and the composer's search mode`}
                    className={cn("size-6", TOUCH_TARGET)}
                    onClick={() => {
                        onChange({});
                    }}
                    size="icon-xs"
                    title={t`Follow the chat's model and the composer's search mode`}
                    type="button"
                    variant="ghost"
                >
                    <ArrowCounterClockwiseIcon aria-hidden="true" className="size-3" />
                </Button>
            )}
        </div>
    );
};

const QueueChipOptions: FC<QueueChipOptionsProps> = (props) => {
    const canChooseModel = useQueuedModelChoice();

    return canChooseModel ? <QueueChipPickers {...props} /> : null;
};

export default QueueChipOptions;
