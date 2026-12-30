"use client";

import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { resolveRetiredModelId } from "@neore/ai/models";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Switch } from "@neore/ui/components/switch";
import { XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { getCreatorDisplayName } from "@/components/model-picker/utilities";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import type { ModelFilterRules } from "@/hooks/use-model-filter-rules";
import { useBlockedCreators, useUpdateModelFilterRules, withoutCreator } from "@/hooks/use-model-filter-rules";

/** The list with `value` removed when present, added when not. */
const toggled = (list: ReadonlyArray<string> | undefined, value: string) => {
    const current = list ?? [];

    return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
};

const REGIONS = [
    { code: "US", description: msg`Models hosted in US data centers`, label: msg`United States` },
    { code: "EU", description: msg`Models hosted in EU data centers (GDPR compliant)`, label: msg`European Union` },
] as const;

const PROVIDERS = [
    { id: "google", label: "Google" },
    { id: "openrouter", label: "OpenRouter" },
    { id: "groq", label: "Groq" },
    { id: "xai", label: "xAI" },
    { id: "openai", label: "OpenAI" },
    { id: "requesty", label: "Requesty" },
    { id: "cloudflare", label: "Cloudflare Workers AI" },
] as const;

const ModelFilterSettings: FC = () => {
    const { i18n, t } = useLingui();
    const { isLoaded, rules: storedRules, updateRules: saveRules } = useUpdateModelFilterRules();

    const [modelInput, setModelInput] = useState("");

    const rules: ModelFilterRules = storedRules ?? {};
    const { blockedCreators, isPending: blockedCreatorsPending, setBlockedCreators } = useBlockedCreators();

    const restoreCreator = async (slug: string) => {
        try {
            await setBlockedCreators((current) => withoutCreator(current, slug));
            toast.success(t`Filter rules updated`);
        } catch {
            toast.error(t`Failed to update filter rules`);
        }
    };

    // Each edit is applied to the newest saved rules, so a lab hidden in the picker a moment ago is not lost.
    const updateRules = async (update: (current: ModelFilterRules) => ModelFilterRules) => {
        try {
            await saveRules(update);

            toast.success(t`Filter rules updated`);
        } catch {
            toast.error(t`Failed to update filter rules`);
        }
    };

    const toggleRegion = (regionCode: string, listType: "allowedRegions" | "blockedRegions") => {
        void updateRules((current) => {
            return { ...current, [listType]: toggled(current[listType], regionCode) };
        });
    };

    const toggleProvider = (providerId: string, listType: "allowedProviders" | "blockedProviders") => {
        void updateRules((current) => {
            return { ...current, [listType]: toggled(current[listType], providerId) };
        });
    };

    const addBlockedModel = () => {
        const modelId = modelInput.trim();

        // Enter reaches here while the Block button is off: keep what was typed.
        if (!modelId || !isLoaded) return;

        // A saved block of a model Cloudflare removed is a block of the model that now runs it: one entry per model.
        const blocked = resolveRetiredModelId(modelId);

        if (rules.blockedModels?.some((m) => resolveRetiredModelId(m) === blocked)) {
            toast.error(t`Model already blocked`);

            return;
        }

        void updateRules((current) => {
            return { ...current, blockedModels: [...(current.blockedModels ?? []).filter((m) => resolveRetiredModelId(m) !== blocked), blocked] };
        });
        setModelInput("");
    };

    const removeBlockedModel = (modelId: string) => {
        void updateRules((current) => {
            // Every saved spelling of the model goes, or a block saved under a removed id would keep applying.
            return { ...current, blockedModels: (current.blockedModels ?? []).filter((m) => resolveRetiredModelId(m) !== resolveRetiredModelId(modelId)) };
        });
    };

    const resetAll = async () => {
        try {
            await saveRules(() => {
                return {};
            });
            toast.success(t`All filter rules cleared`);
        } catch {
            toast.error(t`Failed to clear filter rules`);
        }
    };

    const hasAnyRules =
        (rules.allowedRegions && rules.allowedRegions.length > 0) ||
        (rules.blockedRegions && rules.blockedRegions.length > 0) ||
        (rules.blockedModels && rules.blockedModels.length > 0) ||
        (rules.blockedCreators && rules.blockedCreators.length > 0) ||
        (rules.allowedProviders && rules.allowedProviders.length > 0) ||
        (rules.blockedProviders && rules.blockedProviders.length > 0) ||
        rules.requireZDR ||
        rules.denyDataCollection;

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <SettingsCard
                    className="min-w-0 flex-1 basis-64"
                    description={t`Rules for all your chats. A model that breaks one cannot be picked or used.`}
                    title={t`Restrictions`}
                />
                {hasAnyRules && (
                    <Button disabled={!isLoaded} onClick={resetAll} size="sm" variant="outline">
                        {t`Clear all rules`}
                    </Button>
                )}
            </div>

            {/* Region Filtering */}
            <SettingsCard
                description={
                    <>
                        {t`The part of the world a model runs in, for example for GDPR.`}{" "}
                        {t`Any rule here hides the Cloudflare Workers AI models, as they can run anywhere.`}
                    </>
                }
                title={t`Where models run`}
            >
                <SettingsRow
                    control={
                        <>
                            {REGIONS.map((region) => {
                                const isSelected = rules.allowedRegions?.includes(region.code) ?? false;

                                return (
                                    <Button
                                        className="h-8 text-xs"
                                        disabled={!isLoaded}
                                        key={region.code}
                                        onClick={() => toggleRegion(region.code, "allowedRegions")}
                                        size="sm"
                                        title={i18n._(region.description)}
                                        variant={isSelected ? "default" : "outline"}
                                    >
                                        {i18n._(region.label)}
                                        {isSelected && <Badge className="bg-background text-foreground ml-1.5 h-4 px-1 text-xs">{t`On`}</Badge>}
                                    </Button>
                                );
                            })}
                        </>
                    }
                    description={t`Pick none to allow every region.`}
                    title={t`Only these regions`}
                />
                <SettingsRow
                    control={
                        <>
                            {REGIONS.map((region) => {
                                const isSelected = rules.blockedRegions?.includes(region.code) ?? false;

                                return (
                                    <Button
                                        className="h-8 text-xs"
                                        disabled={!isLoaded}
                                        key={region.code}
                                        onClick={() => toggleRegion(region.code, "blockedRegions")}
                                        size="sm"
                                        title={i18n._(region.description)}
                                        variant={isSelected ? "destructive" : "outline"}
                                    >
                                        {i18n._(region.label)}
                                        {isSelected && <Badge className="bg-background text-foreground ml-1.5 h-4 px-1 text-xs">{t`Blocked`}</Badge>}
                                    </Button>
                                );
                            })}
                        </>
                    }
                    description={t`A model that runs in no other region cannot be used.`}
                    title={t`Never these regions`}
                />
            </SettingsCard>

            {/* Provider Filtering */}
            <SettingsCard description={t`The companies that run the models and see your requests.`} title={t`Providers`}>
                <SettingsRow description={t`Pick none to allow every provider.`} title={t`Only these providers`}>
                    <div className="flex flex-wrap gap-2">
                        {PROVIDERS.map((provider) => {
                            const isSelected = rules.allowedProviders?.includes(provider.id) ?? false;

                            return (
                                <Button
                                    className="h-8 text-xs"
                                    disabled={!isLoaded}
                                    key={provider.id}
                                    onClick={() => toggleProvider(provider.id, "allowedProviders")}
                                    size="sm"
                                    variant={isSelected ? "default" : "outline"}
                                >
                                    {provider.label}
                                    {isSelected && <Badge className="bg-background text-foreground ml-1.5 h-4 px-1 text-xs">{t`On`}</Badge>}
                                </Button>
                            );
                        })}
                    </div>
                </SettingsRow>
                <SettingsRow description={t`They never get a request of yours.`} title={t`Never these providers`}>
                    <div className="flex flex-wrap gap-2">
                        {PROVIDERS.map((provider) => {
                            const isSelected = rules.blockedProviders?.includes(provider.id) ?? false;

                            return (
                                <Button
                                    className="h-8 text-xs"
                                    disabled={!isLoaded}
                                    key={provider.id}
                                    onClick={() => toggleProvider(provider.id, "blockedProviders")}
                                    size="sm"
                                    variant={isSelected ? "destructive" : "outline"}
                                >
                                    {provider.label}
                                    {isSelected && <Badge className="bg-background text-foreground ml-1.5 h-4 px-1 text-xs">{t`Blocked`}</Badge>}
                                </Button>
                            );
                        })}
                    </div>
                </SettingsRow>
            </SettingsCard>

            {/* Hidden labs: written by the model picker's "Hide" action, restored here */}
            <SettingsCard description={t`They only leave the model picker. A model you already use keeps working.`} title={t`Hidden in the model picker`}>
                <div className="py-3">
                    {blockedCreators.length === 0 ? (
                        <p className="text-muted-foreground text-sm">{t`No labs are hidden.`}</p>
                    ) : (
                        <div className="flex flex-wrap gap-1.5">
                            {blockedCreators.map((slug) => {
                                const name = getCreatorDisplayName(slug);

                                return (
                                    <Badge className="gap-1 pr-1 text-xs" key={slug} variant="secondary">
                                        {name}
                                        <button
                                            aria-label={t`Show ${name} in model picker`}
                                            className="hover:bg-foreground/10 ml-0.5 rounded p-0.5"
                                            disabled={blockedCreatorsPending || !isLoaded}
                                            onClick={() => restoreCreator(slug)}
                                            type="button"
                                        >
                                            <XIcon aria-hidden="true" className="h-3 w-3" />
                                        </button>
                                    </Badge>
                                );
                            })}
                        </div>
                    )}
                </div>
            </SettingsCard>

            {/* Model Block List */}
            <SettingsCard description={t`Add a model by its ID. It is never used.`} title={t`Blocked models`}>
                <div className="space-y-3 py-3">
                    <div className="flex gap-2">
                        <Input
                            className="flex-1"
                            onChange={(e) => setModelInput(e.target.value)}
                            onKeyDown={(e) => {
                                // Enter also confirms an IME candidate; ignore it mid-composition.
                                if (e.nativeEvent.isComposing) {
                                    return;
                                }

                                if (e.key === "Enter") {
                                    addBlockedModel();
                                }
                            }}
                            placeholder={t`Model ID, such as llama-4-scout`}
                            value={modelInput}
                        />
                        <Button disabled={!isLoaded || !modelInput.trim()} onClick={addBlockedModel} size="sm" variant="outline">
                            {t`Block`}
                        </Button>
                    </div>

                    {rules.blockedModels && rules.blockedModels.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                            {[...new Set(rules.blockedModels.map((id) => resolveRetiredModelId(id)))].map((modelId) => (
                                <Badge className="gap-1 pr-1 text-xs" key={modelId} variant="destructive">
                                    {modelId}
                                    <button
                                        aria-label={t`Remove ${modelId} from blocked list`}
                                        className="hover:bg-destructive-foreground/20 ml-0.5 rounded p-0.5"
                                        disabled={!isLoaded}
                                        onClick={() => removeBlockedModel(modelId)}
                                        type="button"
                                    >
                                        <XIcon aria-hidden="true" className="size-3" />
                                    </button>
                                </Badge>
                            ))}
                        </div>
                    )}
                </div>
            </SettingsCard>

            {/* Privacy Settings */}
            <SettingsCard
                description={
                    <>
                        {t`What a provider may do with your prompts. Works for models that run through OpenRouter.`}{" "}
                        {t`Both hide the Cloudflare Workers AI models, which cannot promise it.`}
                    </>
                }
                title={t`Privacy`}
            >
                <SettingsRow
                    control={
                        <Switch
                            aria-label={t`Never store my prompts`}
                            checked={rules.requireZDR ?? false}
                            disabled={!isLoaded}
                            id="filter-require-zdr"
                            onCheckedChange={(checked) =>
                                updateRules((current) => {
                                    return { ...current, requireZDR: checked || undefined };
                                })
                            }
                        />
                    }
                    description={t`Only providers that promise to keep nothing (zero data retention, ZDR).`}
                    htmlFor="filter-require-zdr"
                    title={t`Never store my prompts`}
                />
                <SettingsRow
                    control={
                        <Switch
                            aria-label={t`Never train on my data`}
                            checked={rules.denyDataCollection ?? false}
                            disabled={!isLoaded}
                            id="filter-deny-data-collection"
                            onCheckedChange={(checked) =>
                                updateRules((current) => {
                                    return { ...current, denyDataCollection: checked || undefined };
                                })
                            }
                        />
                    }
                    description={t`Leaves out providers that may train on your data or collect how you use it.`}
                    htmlFor="filter-deny-data-collection"
                    title={t`Never train on my data`}
                />
            </SettingsCard>
        </div>
    );
};

export default ModelFilterSettings;
