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
import { RotateCcwIcon } from "lucide-react";
import type { FC } from "react";

import { ModelPickerButton } from "@/components/model-picker";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { selectSearchMode, useModelStore } from "@/features/chat/core/stores/model-store";
import type { QueuedOverrides } from "@/features/chat/core/utils/prompt-queue";
import { showError } from "@/lib/toast";

import ComposerSearchMode from "./composer-search-mode";
import useQueuedModelChoice from "./use-queued-model-choice";
import useQueuedSkillControls from "./use-queued-skill-controls";

interface QueueChipOptionsProps extends QueuedOverrides {
    /** The text being edited: a skill it invokes takes over the model and search mode. */
    draft: string;
    /** Both picks replace what the edit had, so each change names the other as it stands. */
    onChange: (overrides: QueuedOverrides) => void;
}

const QueueChipOptions: FC<QueueChipOptionsProps> = ({ draft, model, onChange, searchMode }) => {
    const { t } = useLingui();
    const { model: chatModel } = useChatThread();
    const composerSearchMode = useModelStore(selectSearchMode);
    const canChooseModel = useQueuedModelChoice();
    // An invoked skill runs on its own preferred model and search mode, whatever was picked here (`chat/execute.ts`).
    const skill = useQueuedSkillControls(draft);

    if (!canChooseModel) {
        return null;
    }

    // A model that cannot call tools gets none of a search mode's tools, so Chat is the only mode it can run.
    const withoutTools = staticUnsupportedModels.has(model ?? chatModel);
    const skillNotice = skill.known
        ? (skill.model && skill.searchMode && t`This skill sets the model and search mode.`) ||
          (skill.model && t`This skill sets the model.`) ||
          t`This skill sets the search mode.`
        : t`Checking which settings this skill sets.`;

    return (
        <div className="flex shrink-0 items-center gap-1">
            <ModelPickerButton
                className="hover:bg-surface-row-hover text-foreground h-6 max-w-[160px] rounded-lg bg-transparent"
                disabled={skill.model}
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
                variant="ghost"
            />
            <ComposerSearchMode
                disabled={withoutTools || skill.searchMode}
                mode={withoutTools ? "chat" : (searchMode ?? composerSearchMode)}
                onModeChange={(picked) => {
                    onChange({ model, searchMode: picked });
                }}
            />
            {(skill.model || skill.searchMode) && (
                <span className="text-muted-foreground text-[11px]" role="note">
                    {skillNotice}
                </span>
            )}
            {(model !== undefined || searchMode !== undefined) && (
                <Button
                    aria-label={t`Follow the chat's model and the composer's search mode`}
                    className="size-6"
                    onClick={() => {
                        onChange({});
                    }}
                    size="icon-xs"
                    title={t`Follow the chat's model and the composer's search mode`}
                    type="button"
                    variant="ghost"
                >
                    <RotateCcwIcon aria-hidden="true" className="size-3" />
                </Button>
            )}
        </div>
    );
};

export default QueueChipOptions;
