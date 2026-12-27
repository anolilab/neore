import { useModelStore } from "@/features/chat/core/stores/model-store";
import { peekParkedModelState } from "@/features/chat/split/composer-drafts";

/**
 * Whether the person has a model pick or settings for this chat that they have not sent: the composer's next send of the chat would
 * carry them, which a background send does not. They are in the model store while it describes the chat (leaving it for a page outside
 * the chat keeps them there; leaving it for another chat drops them), or parked under the chat while a split view holds it unfocused.
 */
export const holdsUnsentSettings = (threadId: string): boolean => {
    const { pendingSettings, selectedModelThreadId, userChangedModel } = useModelStore.getState();

    if (selectedModelThreadId === threadId && (userChangedModel || pendingSettings !== undefined)) {
        return true;
    }

    const parked = peekParkedModelState(threadId);

    return parked !== undefined && (parked.userChangedModel || parked.userChangedMode || parked.pendingSettings !== undefined);
};
