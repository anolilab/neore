"use client";

/**
 * The model and search mode of a queued message, picked in its chip's editor with the composer's own controls.
 *
 * The picks are written to the open edit's draft only (`queue-edit-store.ts`), never to the thread or the composer's store:
 * `ComposerModelSelector`'s `changeModel` would switch the thread's agent and change the composer's next draft. Save hands
 * them to the queued message, and its send carries them alone (`SendMessageOptions`).
 */

import { useLingui } from "@lingui/react/macro";
import { enabledModelOf, isCustomModelId } from "@neore/ai/models";
import type { FC } from "react";

import { ModelPickerButton } from "@/components/model-picker";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { selectSearchMode, useModelStore } from "@/features/chat/core/stores/model-store";
import type { QueuedOverrides } from "@/features/chat/core/utils/prompt-queue";
import { showError } from "@/lib/toast";

import { useBotThread } from "./composer-model-selector";
import ComposerSearchMode from "./composer-search-mode";

interface QueueChipOptionsProps extends QueuedOverrides {
    /** Both picks replace what the edit had, so each change names the other as it stands. */
    onChange: (overrides: QueuedOverrides) => void;
}

/** What a chip's editor may change: a hosted text chat that runs on the model a send names. */
const useQueuedModelChoice = (): boolean => {
    const { model, thread } = useChatThread();
    const { isAnonymous } = useIsAnonymous();
    const { isBotThread } = useBotThread();

    // Each of these runs on a model the send does not name: a bot's, a switched thread's agent, Auto's route, the paired
    // computer's agent; a local model's turn never reaches the gateway; a media or group chat is not a plain text send.
    return (
        thread !== undefined &&
        thread !== null &&
        !isAnonymous &&
        !isBotThread &&
        !thread.activeAgent &&
        thread.autoModel !== true &&
        thread.runner !== "host" &&
        !thread.groupChat &&
        !thread.multiChat &&
        (thread.mode === undefined || thread.mode === "text") &&
        !isCustomModelId(model)
    );
};

const QueueChipOptions: FC<QueueChipOptionsProps> = ({ model, onChange, searchMode }) => {
    const { t } = useLingui();
    const { model: chatModel } = useChatThread();
    const composerSearchMode = useModelStore(selectSearchMode);
    const canChooseModel = useQueuedModelChoice();

    if (!canChooseModel) {
        return null;
    }

    return (
        <div className="flex shrink-0 items-center gap-1">
            <ModelPickerButton
                className="hover:bg-surface-row-hover text-foreground h-6 max-w-[160px] rounded-lg bg-transparent"
                modelId={model ?? chatModel}
                onSelect={(picked) => {
                    // A queued message is a text turn: the composer's mode is not this message's to change.
                    if (enabledModelOf(picked, { mode: "text" }) === undefined) {
                        showError(t`Pick a text model for a queued message.`);

                        return;
                    }

                    // The chat's own model is no override: the message goes on following it.
                    onChange({ model: picked === chatModel ? undefined : picked, searchMode });
                }}
                size="sm"
                variant="ghost"
            />
            <ComposerSearchMode
                mode={searchMode ?? composerSearchMode}
                onModeChange={(picked) => {
                    onChange({ model, searchMode: picked === composerSearchMode ? undefined : picked });
                }}
            />
        </div>
    );
};

export default QueueChipOptions;
