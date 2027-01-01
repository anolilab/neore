import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { effortForRun, resolveRetiredModelId } from "@neore/ai/models";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import useCustomModels from "@/features/settings/hooks/use-custom-models";
import useFeatureFlaggedModels, { useFeatureFlaggedModelsSettled } from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

import { useModelStore } from "../stores/model-store";

/**
 * Starts new chats on the text model saved in Settings (`defaultModels.textToText`), one of the person's own endpoints included.
 * A saved model that is no longer offered to them (an endpoint removed, a model hidden) counts as none.
 */
const useSavedDefaultModel = (): void => {
    const crpc = useCRPC();
    const { data: preferences } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));
    const saved = (preferences?.defaultModels as { textToText?: string } | undefined)?.textToText;
    const wanted = saved === undefined ? undefined : resolveRetiredModelId(saved);
    const isCustom = wanted?.startsWith("custom:") === true;
    const hostedModels = useFeatureFlaggedModels();
    const customModels = useCustomModels(isCustom);
    const isHostedSettled = useFeatureFlaggedModelsSettled();
    const isOffered = [...hostedModels, ...customModels].some((model) => model.id === wanted);
    // An empty custom list may only be a list still loading: the default waits for it, and a new chat starts on ours meanwhile.
    const isKnown = preferences !== undefined && (isOffered || isCustom || isHostedSettled);
    const isUsed = isKnown && isOffered && wanted !== undefined;
    const model = isUsed ? wanted : DEFAULT_CHAT_MODEL;
    const effort = isUsed && saved !== undefined ? effortForRun(saved, undefined) : undefined;

    useEffect(() => {
        if (isKnown) {
            useModelStore.getState().setActualDefaultModel(model, effort);
        }
    }, [effort, isKnown, model]);
};

export default useSavedDefaultModel;
