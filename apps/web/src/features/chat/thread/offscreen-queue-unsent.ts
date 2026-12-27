import { useModelStore } from "@/features/chat/core/stores/model-store";
import { peekParkedModelState } from "@/features/chat/split/composer-drafts";

/** What the composer would still carry into its next send of a chat, and the background send would not. */
export interface UnsentSettings {
    /** Settings the person changed in the chat and has not sent (`pendingSettings`): the next send carries them. */
    hasPendingSettings: boolean;
    /** The model the person picked in the composer, when they did: compared with the chat's own after its row is read. */
    pickedModel: string | undefined;
}

/**
 * The person's unsent choices for this chat. They are in the model store while it describes the chat (leaving it for a page outside
 * the chat keeps them there; leaving it for another chat drops them), or parked under the chat while a split view holds it unfocused.
 *
 * A picked model is not an unsent one: the flag stays set after the send that saved it. It holds a message only while it differs from
 * the model the chat's row now says (`holdForThread`).
 */
export const readUnsentSettings = (threadId: string): UnsentSettings => {
    const { pendingSettings, selectedModel, selectedModelThreadId, userChangedModel } = useModelStore.getState();

    if (selectedModelThreadId === threadId) {
        return { hasPendingSettings: pendingSettings !== undefined, pickedModel: userChangedModel ? selectedModel : undefined };
    }

    const parked = peekParkedModelState(threadId);

    return { hasPendingSettings: parked?.pendingSettings !== undefined, pickedModel: parked?.userChangedModel === true ? parked.model : undefined };
};
