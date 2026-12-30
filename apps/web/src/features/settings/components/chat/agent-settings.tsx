"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Switch } from "@neore/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { useCRPC } from "@/lib/lunora/crpc";

import SetupApprovalsSettings from "./setup-approvals-settings";

type BrowserClickMode = "page" | "pointer" | "all";

/** The stored click mode as one of the three modes; anything else (an unset or unknown value) is the safe default, "page". */
const toBrowserClickMode = (value: unknown): BrowserClickMode => {
    if (value === "pointer" || value === "all") {
        return value;
    }

    return "page";
};

/** How the agent works on a task, whose name its commits carry, how its browser clicks, and what a project's setup may run. */
const AgentSettings: FC = () => {
    const { t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const {
        data: aiPreferences,
        isError: isAIPreferencesError,
        isLoading,
        refetch: refetchAIPreferences,
    } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));
    const updateAIUserPreferencesMutation = useMutation(crpc.auth.functions.updateAIUserPreferences.mutationOptions());
    // Server-written (not in the generic settings save): the commit identity has its own setter.
    const setCommitIdentityMutation = useMutation(
        crpc.coding_agents.functions.setCodingAgentCommitIdentity.mutationOptions({
            onError: () => {
                toast.error(t`Settings for ${requestNouns} could not be updated`);
            },
            onSuccess: () => {
                void queryClient.invalidateQueries({ queryKey: crpc.auth.functions.getAIUserPreferences.queryKey({}) });
                toast.success(t`Settings for ${requestNouns} updated`);
            },
        }),
    );

    const browserClickModeOptions: ReadonlyArray<{ description: string; label: string; mode: BrowserClickMode }> = [
        {
            description: t`The page is checked and clicked in one step, so nothing can change between them. Hover and press handlers respond. Popups and checks that need a real click may not work.`,
            label: t`Checked in the page (recommended)`,
            mode: "page",
        },
        {
            description: t`Ordinary buttons and links are checked, then clicked for real, so popups and real-click checks work. A page can change one in the moment between that check and the press, and that press is not checked again, so an ordinary button can become a purchase unseen. Purchases you approve are still checked in the page.`,
            label: t`Real clicks, purchases checked in the page`,
            mode: "pointer",
        },
        {
            description: t`Ordinary clicks are checked, then made for real. A page can change an ordinary button between the check and the press, so it can become a purchase unseen. Purchases you approve are still checked in the page.`,
            label: t`Real clicks for everything`,
            mode: "all",
        },
    ];

    // Server-written too: how the agent's browser clicks has its own setter, like the commit identity.
    const setBrowserClickModeMutation = useMutation(
        crpc.chat.functions.setBrowserClickMode.mutationOptions({
            onError: () => {
                toast.error(t`Failed to update browser click settings`);
            },
            onSuccess: () => {
                void queryClient.invalidateQueries({ queryKey: crpc.auth.functions.getAIUserPreferences.queryKey({}) });
                toast.success(t`Browser click settings updated`);
            },
        }),
    );

    if (isLoading) {
        return <div className="text-muted-foreground text-sm">{t`Loading...`}</div>;
    }

    const handleToggle = (field: string, value: boolean) => {
        updateAIUserPreferencesMutation.mutate(
            { [field]: value },
            {
                onError: () => {
                    toast.error(t`Failed to update agent settings`);
                },
                onSuccess: () => {
                    toast.success(t`Agent settings updated`);
                },
            },
        );
    };

    return (
        <div className="space-y-8">
            <SettingsCard description={t`The first three add about 100 to 200 tokens each to a chat.`} title={t`How the agent works`}>
                <SettingsRow
                    control={
                        <Switch
                            checked={aiPreferences?.enablePlanner ?? false}
                            disabled={updateAIUserPreferencesMutation.isPending}
                            id="enablePlanner"
                            onCheckedChange={(checked: boolean) => handleToggle("enablePlanner", checked)}
                        />
                    }
                    description={t`Splits a big task into steps and shows how far it is.`}
                    htmlFor="enablePlanner"
                    title={t`Make a plan first`}
                />
                <SettingsRow
                    control={
                        <Switch
                            checked={aiPreferences?.enableKnowledge ?? false}
                            disabled={updateAIUserPreferencesMutation.isPending}
                            id="enableKnowledge"
                            onCheckedChange={(checked: boolean) => handleToggle("enableKnowledge", checked)}
                        />
                    }
                    description={t`Works by proven methods and guidelines of the field you ask about.`}
                    htmlFor="enableKnowledge"
                    title={t`Follow best practices`}
                />
                <SettingsRow
                    control={
                        <Switch
                            checked={aiPreferences?.enableDatasource ?? false}
                            disabled={updateAIUserPreferencesMutation.isPending}
                            id="enableDatasource"
                            onCheckedChange={(checked: boolean) => handleToggle("enableDatasource", checked)}
                        />
                    }
                    description={t`Prefers reliable sources and checks facts. Good for research.`}
                    htmlFor="enableDatasource"
                    title={t`Check sources`}
                />
                <SettingsRow
                    control={
                        <Switch
                            checked={aiPreferences?.autoMediaEnrichment ?? false}
                            disabled={updateAIUserPreferencesMutation.isPending}
                            id="autoMediaEnrichment"
                            onCheckedChange={(checked: boolean) => handleToggle("autoMediaEnrichment", checked)}
                        />
                    }
                    description={t`When the agent searches, matching pictures and videos show in the reply.`}
                    htmlFor="autoMediaEnrichment"
                    title={t`Add pictures and videos`}
                />
                <SettingsRow
                    control={
                        <Switch
                            checked={aiPreferences?.autoDetectComplexity ?? false}
                            disabled={updateAIUserPreferencesMutation.isPending}
                            id="autoDetectComplexity"
                            onCheckedChange={(checked: boolean) => handleToggle("autoDetectComplexity", checked)}
                        />
                    }
                    description={t`Turns on planning, best practices and source checks for a hard task, also when they are off above.`}
                    htmlFor="autoDetectComplexity"
                    title={t`Decide by itself`}
                />
            </SettingsCard>

            <SettingsCard description={t`Who a ${requestNoun}'s commits are made as`} title={t`Coding agent ${requestNouns}`}>
                <SettingsRow
                    control={
                        <Switch
                            aria-describedby="commitAsMeDescription"
                            checked={aiPreferences?.codingAgentCommitIdentity === "user"}
                            disabled={setCommitIdentityMutation.isPending || isAIPreferencesError}
                            id="commitAsMe"
                            onCheckedChange={(checked: boolean) => setCommitIdentityMutation.mutate({ identity: checked ? "user" : "agent" })}
                        />
                    }
                    description={t`Commits are made under your name and email, with Neore Agent listed as co-author. Off keeps the agent as the author, and so does an account without a name or a verified email.`}
                    descriptionId="commitAsMeDescription"
                    htmlFor="commitAsMe"
                    title={t`Commit as me`}
                >
                    <p className="text-destructive text-sm empty:-mt-3 empty:h-0" id="commitAsMeError" role="status">
                        {isAIPreferencesError ? t`Something went wrong. Try again.` : null}
                    </p>
                    {isAIPreferencesError ? (
                        <Button aria-describedby="commitAsMeError" className="mt-2" onClick={() => refetchAIPreferences()} size="sm" variant="outline">
                            {t`Retry`}
                        </Button>
                    ) : null}
                </SettingsRow>
            </SettingsCard>

            <SettingsCard
                description={t`How the agent's browser presses buttons and links`}
                title={<span id="browserClickModeTitle">{t`Browser clicks`}</span>}
            >
                <div className="py-3">
                    <RadioGroup
                        aria-labelledby="browserClickModeTitle"
                        className="gap-4"
                        disabled={setBrowserClickModeMutation.isPending || isAIPreferencesError}
                        onValueChange={(value: unknown) => setBrowserClickModeMutation.mutate({ mode: toBrowserClickMode(value) })}
                        value={toBrowserClickMode(aiPreferences?.browserClickMode)}
                    >
                        {browserClickModeOptions.map((option) => (
                            <label className="flex cursor-pointer items-start gap-3" htmlFor={`browser-click-mode-${option.mode}`} key={option.mode}>
                                <RadioGroupItem className="mt-0.5" id={`browser-click-mode-${option.mode}`} value={option.mode} />
                                <span className="min-w-0 flex-1 space-y-1">
                                    <span className="block text-sm font-medium">{option.label}</span>
                                    <span className="text-muted-foreground block text-xs">{option.description}</span>
                                </span>
                            </label>
                        ))}
                    </RadioGroup>
                </div>
            </SettingsCard>

            <SetupApprovalsSettings />
        </div>
    );
};

export default AgentSettings;
