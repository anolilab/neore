import { requiresPaidPlan } from "@neore/ai/models";

import { useChatActions } from "@/features/chat/core/context/chat-context";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

/**
 * Opens a new chat in this mode with the words as its draft. The model is one the free plan may run, as the page promises; a text
 * model the visitor picked stays.
 */
const useMakeInChat = (mode: "image" | "text" | "video"): ((prompt: string) => void) => {
    const models = useFeatureFlaggedModels();
    const { sendMessage } = useChatActions();

    return (prompt) => {
        const { selectedModel, setComposerMode, setSelectedModel } = useModelStore.getState();
        const picked = models.find((candidate) => candidate.id === selectedModel);
        const keepsPicked = mode === "text" && picked !== undefined && (picked.mode ?? "text") === "text";
        const model = models.find((candidate) => candidate.enabled && (candidate.mode ?? "text") === mode && !requiresPaidPlan(candidate));

        setComposerMode(mode, undefined, true);

        if (model && !keepsPicked) {
            setSelectedModel(model.id, undefined);
        }

        void sendMessage(prompt);
    };
};

export default useMakeInChat;
