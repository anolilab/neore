"use client";

import { useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { ProviderIcon } from "@neore/ui/components/ai-elements/provider-icon";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useId } from "react";

import { findModelById } from "@/components/model-picker/utilities";
import SettingsRow from "@/components/settings/settings-row";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

interface ModelSelectProps<Field extends string> {
    description: string;
    disabled?: boolean;
    /** Shown for "no model" when there is no system default to name. */
    emptyLabel?: string;
    field: Field;
    label: string;
    /** The list is still being read: an empty `models` then means "not known yet", not "none". */
    loading?: boolean;
    models: GatewayModel[];
    onChange: (field: Field, modelId: string | null) => void;
    /** Draws the setting as a row of a settings box (`SettingsRow`) instead of a free-standing label and select. */
    row?: boolean;
    /** The system fallback model ID shown in the "System default" option */
    systemDefaultId?: string;
    value: string | undefined;
}

const ModelSelect = <Field extends string>({
    description,
    disabled,
    emptyLabel,
    field,
    label,
    loading,
    models,
    onChange,
    row,
    systemDefaultId,
    value,
}: ModelSelectProps<Field>) => {
    const { t } = useLingui();
    const labelId = useId();
    // A saved retired id shows the model that now runs it, and is selected as that one.
    const selectedModel = findModelById(models, value);
    const allModels = useFeatureFlaggedModels();
    const systemDefaultModel = findModelById(allModels, systemDefaultId);

    const systemDefaultLabel = systemDefaultModel ? systemDefaultModel.name : (emptyLabel ?? t`System default`);
    // A list still being read offers nothing yet, whatever it holds so far.
    const empty = loading === true || models.length === 0;
    const emptyListLabel = loading === true ? t`Loading models…` : t`No models available`;

    const picker = (
        <Select<string> disabled={disabled || empty} onValueChange={(v) => onChange(field, v)} value={selectedModel?.id ?? value ?? null}>
            <SelectTrigger aria-labelledby={labelId} className="w-48 shrink-0">
                <SelectValue placeholder={empty ? emptyListLabel : systemDefaultLabel}>
                    {selectedModel && (
                        <span className="flex items-center gap-1.5 truncate">
                            <ProviderIcon
                                className="size-3 shrink-0"
                                provider={selectedModel.provider ?? selectedModel.displayProvider ?? ""}
                                providerIcon={selectedModel.id.split("/", 1)[0] ?? selectedModel.displayProvider ?? ""}
                            />
                            <span className="truncate">{selectedModel.name}</span>
                        </span>
                    )}
                </SelectValue>
            </SelectTrigger>
            <SelectContent align="end" className="max-h-64">
                <SelectItem value={null as unknown as string}>
                    {systemDefaultModel ? (
                        <span className="flex items-center gap-1.5">
                            <ProviderIcon
                                className="size-3 shrink-0"
                                provider={systemDefaultModel.provider ?? systemDefaultModel.displayProvider ?? ""}
                                providerIcon={systemDefaultModel.id.split("/", 1)[0] ?? systemDefaultModel.displayProvider ?? ""}
                            />
                            <span className="text-muted-foreground truncate">{systemDefaultModel.name}</span>
                            <span className="text-muted-foreground/60 text-xs">{t`(default)`}</span>
                        </span>
                    ) : (
                        <span className="text-muted-foreground">{emptyLabel ?? t`System default`}</span>
                    )}
                </SelectItem>
                {models.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                        <span className="flex items-center gap-1.5">
                            <ProviderIcon
                                className="size-3 shrink-0"
                                provider={m.provider ?? m.displayProvider ?? ""}
                                providerIcon={m.id.split("/", 1)[0] ?? m.displayProvider ?? ""}
                            />
                            <span className="truncate">{m.name}</span>
                        </span>
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );

    if (row) {
        return <SettingsRow control={picker} description={description} title={label} titleId={labelId} />;
    }

    return (
        <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-0.5">
                <Label className="text-sm font-medium" id={labelId}>
                    {label}
                </Label>
                <p className="text-muted-foreground text-xs">{description}</p>
            </div>
            {picker}
        </div>
    );
};

export default ModelSelect;
