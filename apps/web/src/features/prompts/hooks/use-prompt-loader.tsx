"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { markComposerDraft, noteSavedPrompt } from "@/features/chat/core/utils/draft-origin";
import useFeatureFlaggedModels, { useFeatureFlaggedModelsSettled } from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

import promptSettingsMessage from "../lib/prompt-settings-message";
import validatePromptSettings, { mergePromptSettings, promptFeaturesToApply } from "../lib/prompt-validation";
import { fillsAnyOf, getAutoPopulatedVariables, organizationValueNames, replaceVariables } from "../lib/prompt-variables";

/**
 * Hook to load a prompt by ID and apply its settings to the chat
 * This is used when navigating to /chat?promptId=xxx.
 */
const usePromptLoader = (promptId: string | undefined) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const models = useFeatureFlaggedModels();
    // The prompt's model is checked against that list, so the check waits for it: an empty list still loading would refuse it.
    const modelsSettled = useFeatureFlaggedModelsSettled();
    const setComposerText = useChatUIStore((state) => state.setComposerText);
    // The prompt last applied or refused. An id, not a flag: a flag reset in a later effect let the apply effect of a changed
    // `promptId` run first and skip the new prompt, which a cache hit hands over in the same render.
    const handledPromptId = useRef<string | undefined>(undefined);

    const setSelectedModel = useModelStore((state) => state.setSelectedModel);
    const setPendingSettings = useModelStore((state) => state.setPendingSettings);

    // Get current user context for auto-populated variables
    const { data: sessionData, isPending: isSessionPending } = useAuthSession();
    const { data: activeOrganization } = useAuthActiveOrganization();

    // Load prompt if promptId is provided
    // `promptId` is the raw `/chat?promptId=…` search param, so the row-id brand has to be applied here.
    const { data: prompt } = useQuery(crpc.prompts.functions.getPrompt.queryOptions(promptId ? { promptId: promptId as Id<"prompts"> } : skipToken));

    useEffect(() => {
        // Leaving the saved prompt's address: opening it again later is a new visit.
        if (!promptId) {
            handledPromptId.current = undefined;

            return;
        }

        // The session too: whose words the prompt holds is told from the viewer's id (`noteSavedPrompt`), and a prompt
        // handled before it loads would stay marked as someone else's for this visit.
        if (!prompt || !modelsSettled || isSessionPending || handledPromptId.current === promptId) {
            return;
        }

        // Validate prompt settings
        const problems = validatePromptSettings(prompt.model, prompt.reasoningEffort, prompt.enabledFeatures, models);

        if (problems.length > 0) {
            const errorMessages = problems.map((problem) => promptSettingsMessage(problem, i18n)).join(" ");

            toast.error(t`Cannot use prompt: ${errorMessages}`);
            handledPromptId.current = promptId;

            return;
        }

        // Apply model settings if configured
        if (prompt.model) {
            setSelectedModel(prompt.model, undefined);
        }

        // Apply reasoning effort and features via pendingSettings (for new threads)
        const enabledFeatures = promptFeaturesToApply(prompt.model, prompt.enabledFeatures, models);

        if (prompt.model || prompt.reasoningEffort !== undefined || enabledFeatures) {
            setPendingSettings((previous) => mergePromptSettings(previous, { enabledFeatures, model: prompt.model, reasoningEffort: prompt.reasoningEffort }));
        }

        // Build variable values with auto-populated ones
        const autoVariables = getAutoPopulatedVariables({
            email: sessionData?.user?.email,
            name: sessionData?.user?.name,
            organization: activeOrganization?.name,
        });

        // Merge with prompt variable defaults
        const values = { ...autoVariables };

        if (prompt.variables) {
            for (const v of prompt.variables) {
                if (!Object.hasOwn(values, v.name) && v.defaultValue) {
                    values[v.name] = v.defaultValue;
                }
            }
        }

        // Replace variables in prompt content
        const content = replaceVariables(prompt.content, values, { keepUnmatched: true });

        // Set the composer text with the prompt content
        setComposerText(content);
        noteSavedPrompt(prompt, sessionData?.user?.id, { replaced: true });

        // The active organization's name filled in is not the person's own words; the prompt's own default for it is its author's.
        if (fillsAnyOf(prompt.content, values, organizationValueNames(undefined, activeOrganization?.name))) {
            markComposerDraft("organizationValue");
        }

        toast.success(t`Prompt loaded`);
        handledPromptId.current = promptId;
    }, [
        promptId,
        prompt,
        models,
        modelsSettled,
        isSessionPending,
        setComposerText,
        setSelectedModel,
        setPendingSettings,
        sessionData,
        activeOrganization,
        i18n,
        t,
    ]);
};

export default usePromptLoader;
