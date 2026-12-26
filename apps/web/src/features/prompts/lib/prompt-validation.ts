import type { GatewayModel } from "@neore/ai/models";

import { findModelById } from "@/components/model-picker/utilities";
import type { PendingSettings } from "@/features/chat/core/stores/model-store";
import { EFFORT_MAX, EFFORT_MIN, supportsReasoningEffort } from "@/features/chat/model-settings/reasoning-effort-steps";

/** One reason the chosen model cannot take what the prompt sets; `promptSettingsMessage` words it. */
export type PromptSettingsProblem =
    | { feature: string; kind: "featureUnsupported"; model: string }
    | { kind: "effortOutOfRange" }
    | { kind: "effortUnsupported"; model: string }
    | { kind: "modelUnavailable"; model: string };

/** Capabilities the model exposes but the user never picks directly. */
const NON_SELECTABLE_FEATURES = new Set(["effort_control", "fast", "reasoning"]);

/** What is wrong with a prompt's settings for the models available now, the model itself first. Empty when they fit. */
const validatePromptSettings = (
    modelId: string | undefined,
    reasoningEffort: number | undefined,
    enabledFeatures: string[] | undefined,
    availableModels: GatewayModel[],
): PromptSettingsProblem[] => {
    // If no model is specified, settings are valid (optional)
    if (!modelId) {
        return [];
    }

    // Find the model in available models
    const model = findModelById(availableModels, modelId);

    if (!model) {
        return [{ kind: "modelUnavailable", model: modelId }];
    }

    // A retired id keeps what was saved with it: its replacement's capabilities say nothing about what the old model took,
    // and the editor hides a control the replacement lacks, so the prompt could never be corrected. Picking a model replaces
    // the id, and the settings are checked against it from then on.
    if (model.id !== modelId) {
        return [];
    }

    const problems: PromptSettingsProblem[] = [];
    const modelName = model.name ?? model.id;

    // Validate reasoning effort if specified
    if (reasoningEffort !== undefined) {
        if (!supportsReasoningEffort(availableModels, modelId)) {
            problems.push({ kind: "effortUnsupported", model: modelName });
        } else if (reasoningEffort < EFFORT_MIN || reasoningEffort > EFFORT_MAX) {
            problems.push({ kind: "effortOutOfRange" });
        }
    }

    const features = enabledFeatures ?? [];
    const availableFeatures = new Set<string>(model.filterCapabilities);

    for (const feature of features) {
        if (!NON_SELECTABLE_FEATURES.has(feature) && !availableFeatures.has(feature)) {
            problems.push({ feature, kind: "featureUnsupported", model: modelName });
        }
    }

    return problems;
};

export default validatePromptSettings;

/**
 * Whether a saved reasoning effort is one the prompt's model can take, for showing it. A retired model's replacement may not take an
 * effort, so the preview leaves it out there; the saved value itself is never changed. When the prompt is sent, the send path
 * drops an effort the model that answers cannot use (per branch in a comparison), so applying a prompt passes it on as saved.
 */
export const promptEffortApplies = (modelId: string | undefined, reasoningEffort: number | undefined, availableModels: GatewayModel[]): boolean => {
    if (reasoningEffort === undefined || !modelId) {
        return reasoningEffort !== undefined;
    }

    const model = findModelById(availableModels, modelId);

    if (model === undefined || model.id === modelId) {
        return true;
    }

    return model.filterCapabilities?.includes("reasoning") === true || model.filterCapabilities?.includes("effort_control") === true;
};

/**
 * The saved features to apply with a prompt. A retired model's saved list was never checked against its replacement, so it is cut to
 * what the replacement has and de-duplicated (the send contract rejects a longer list); the stored list is untouched. Any other
 * model's list was validated and is passed on as saved.
 */
export const promptFeaturesToApply = (modelId: string | undefined, features: string[] | undefined, availableModels: GatewayModel[]): string[] | undefined => {
    if (features === undefined || !modelId) {
        return features;
    }

    const model = findModelById(availableModels, modelId);

    if (model === undefined || model.id === modelId) {
        return features;
    }

    // The capability markers `validatePromptSettings` skips are cut too: the replacement does not advertise them, so they are not its features.
    return [...new Set(features)].filter((feature) => model.filterCapabilities?.includes(feature) === true);
};

/**
 * A new draft's pending settings with a saved prompt's applied: only what the prompt owns is written, so the draft's temporary-chat,
 * retention, effort and feature choices stay unless the prompt sets them. A prompt that names a model turns Auto off (the router would answer with another model), and one that does
 * not leaves Auto as it is.
 */
export const mergePromptSettings = (
    previous: PendingSettings | undefined,
    prompt: { enabledFeatures: string[] | undefined; model: string | undefined; reasoningEffort: number | undefined },
): PendingSettings => {
    // Each setting the prompt owns is written; one it does not (a model-only prompt, or an effort without features) stays as the draft has it.
    return {
        ...previous,
        autoModel: prompt.model ? false : previous?.autoModel,
        ...(prompt.enabledFeatures !== undefined && { enabledFeatures: prompt.enabledFeatures }),
        ...(prompt.reasoningEffort !== undefined && { reasoningEffort: prompt.reasoningEffort }),
    };
};
