import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { resolveRetiredModelId } from "@neore/ai/models";

import type { ModelId } from "../stores/model-store";
import { useModelStore } from "../stores/model-store";

/**
 * Hook to get the current selected model from the store, falling back to DEFAULT_CHAT_MODEL.
 */
const useCurrentModel = (): ModelId => {
    const selectedModel = useModelStore((state) => state.selectedModel);

    return resolveRetiredModelId(selectedModel || DEFAULT_CHAT_MODEL);
};

export default useCurrentModel;
