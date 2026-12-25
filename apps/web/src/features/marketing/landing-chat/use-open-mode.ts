import { requiresPaidPlan } from "@neore/ai/models";

import { useModelStore } from "@/features/chat/core/stores/model-store";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

/** Puts the new chat in this mode, on a model the free plan may run, as the page promises; a text model the visitor picked stays. */
const useOpenMode = (mode: "image" | "text" | "video"): (() => void) => {
    const models = useFeatureFlaggedModels();

    return () => {
        const { selectedModel, setComposerMode, setSelectedModel } = useModelStore.getState();
        const picked = models.find((candidate) => candidate.id === selectedModel);
        const keepsPicked = mode === "text" && picked !== undefined && (picked.mode ?? "text") === "text";
        const model = models.find((candidate) => candidate.enabled && (candidate.mode ?? "text") === mode && !requiresPaidPlan(candidate));

        setComposerMode(mode, undefined, true);

        if (model && !keepsPicked) {
            setSelectedModel(model.id, undefined);
        }
    };
};

export default useOpenMode;
