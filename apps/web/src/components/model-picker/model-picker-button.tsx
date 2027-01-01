"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { enabledModelOf } from "@neore/ai/models";
import { ProviderIcon } from "@neore/ui/components/ai-elements/provider-icon";
import { Button } from "@neore/ui/components/button";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@neore/ui/components/drawer";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import { CaretUpDownIcon } from "@phosphor-icons/react";
import type { ComponentProps, FC } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMediaMatch } from "rooks";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import useFavoriteModels from "@/features/chat/core/hooks/use-favorite-models";
import useModelNicknames from "@/features/chat/core/hooks/use-model-nicknames";
import useCustomModels from "@/features/settings/hooks/use-custom-models";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

import ModelPicker from "./model-picker";
import { findModelById, getModelLabel } from "./utilities";

interface ModelPickerButtonProps {
    className?: string;
    disabled?: boolean;

    /**
     * Also list models from the user's own endpoints. Opt-in: only the chat
     * path (`chat/execute.ts`) knows how to run a `custom:` id.
     */
    includeCustomModels?: boolean;

    /** Open on the `openModelPicker` keyboard shortcut. Only the composer's picker opts in. */
    listenForShortcut?: boolean;
    model?: GatewayModel;
    modelId?: string;
    onSelect?: (modelId: string) => void;
    onSelectMultiple?: (modelIds: string[]) => void;
    placeholder?: string;
    /** When provided (≥2 ids), renders the multi-model comparison trigger */
    selectedModelIds?: string[];
    /** Hides the Parallel tab, for a caller that takes one model only (`onSelectMultiple` is never called). */
    singleOnly?: boolean;
    size?: "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
    /** Lists only enabled text models and hides the type filter, for a caller whose pick must be a text model. */
    textOnly?: boolean;
    /** What a form field gives its control (`FormControl`): the id its label targets and its description and error state. */
    triggerProps?: Pick<ComponentProps<"button">, "aria-describedby" | "aria-invalid" | "id">;
    variant?: "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";
}

/** Stacked provider icon chips for the multi-model trigger. */
const MultiModelChips: FC<{ modelIds: string[]; models: GatewayModel[] }> = ({ modelIds, models }) => {
    const MAX_VISIBLE = 3;
    const visible = modelIds.slice(0, MAX_VISIBLE);
    const overflow = modelIds.length - MAX_VISIBLE;

    return (
        <div className="flex items-center">
            {visible.map((id, i) => {
                const m = findModelById(models, id);
                const provider = m?.provider || m?.displayProvider || id.split("/", 1)[0] || "";

                return (
                    <div
                        className="ring-background bg-muted flex size-4 items-center justify-center overflow-hidden rounded-sm ring-1"
                        key={id}
                        style={{ marginLeft: i === 0 ? 0 : "-5px", zIndex: MAX_VISIBLE - i }}
                    >
                        <ProviderIcon className="size-3" provider={provider} providerIcon={id.split("/", 1)[0] || provider} />
                    </div>
                );
            })}
            {overflow > 0 && (
                <div
                    // repo-rule-disable-next-line pixel-text-size -- a count inside a 16px tile beside the provider icons
                    className="ring-background bg-muted text-muted-foreground flex size-4 items-center justify-center rounded-sm text-[9px] font-semibold ring-1"
                    style={{ marginLeft: "-5px" }}
                >
                    +{overflow}
                </div>
            )}
        </div>
    );
};

const ModelPickerButton: FC<ModelPickerButtonProps> = ({
    className,
    disabled,
    includeCustomModels = false,
    listenForShortcut = false,
    model: modelProp,
    modelId,
    onSelect,
    onSelectMultiple,
    placeholder,
    selectedModelIds,
    singleOnly = false,
    size = "default",
    textOnly = false,
    triggerProps,
    variant = "outline",
}) => {
    const { t } = useLingui();
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const [open, setOpen] = useState(false);
    const defaultPlaceholder = t`Select model...`;
    const { isAnonymous } = useIsAnonymous();
    const gatewayModels = useFeatureFlaggedModels({ applyUserOverrides: true });
    const allGatewayModels = useFeatureFlaggedModels();
    // Custom endpoints only when the picker opens, or when the current pick is
    // one (its label comes from that list) — not on every first paint.
    const customModels = useCustomModels(includeCustomModels && (open || Boolean(modelId?.startsWith("custom:"))));
    // The current model's label only: a hosted custom chat's own model, which the list below does not offer, still names itself.
    const currentCustomModels = useCustomModels(textOnly && Boolean(modelId?.startsWith("custom:")));
    const featureFlaggedModels = useMemo(() => {
        const listed = customModels.length > 0 ? [...gatewayModels, ...customModels] : gatewayModels;

        return textOnly ? listed.filter((entry) => enabledModelOf(entry.id, { mode: "text" }) !== undefined) : listed;
    }, [gatewayModels, customModels, textOnly]);
    const { favoriteModelIds, swapFavorites, toggleFavorite } = useFavoriteModels();
    const { nicknames } = useModelNicknames();

    useEffect(() => {
        if (!listenForShortcut || disabled) {
            return undefined;
        }

        const openPicker = () => setOpen(true);

        // Dispatched by the `openModelPicker` shortcut (`use-keyboard-shortcut-handler.ts`).
        globalThis.addEventListener("openModelPicker", openPicker);

        return () => globalThis.removeEventListener("openModelPicker", openPicker);
    }, [listenForShortcut, disabled]);

    const isComparisonMode = (selectedModelIds?.length ?? 0) >= 2;

    const model = useMemo(() => {
        if (modelProp) {
            return modelProp;
        }

        if (modelId) {
            return findModelById(featureFlaggedModels, modelId) ?? findModelById(allGatewayModels, modelId) ?? findModelById(currentCustomModels, modelId);
        }

        return undefined;
    }, [modelProp, modelId, featureFlaggedModels, allGatewayModels, currentCustomModels]);

    // The picker selects by exact id: a saved retired id opens on the model that now runs it, as the trigger names it.
    const pickerModelId = isComparisonMode ? undefined : (findModelById(featureFlaggedModels, modelId)?.id ?? modelId);

    const handleSelect = useCallback(
        (selectedModelId: string) => {
            onSelect?.(selectedModelId);
            setOpen(false);
        },
        [onSelect],
    );

    const handleSelectMultiple = useCallback(
        (selectedIds: string[]) => {
            onSelectMultiple?.(selectedIds);
            setOpen(false);
        },
        [onSelectMultiple],
    );

    const singleLabel = model ? getModelLabel(model, nicknames) : placeholder || defaultPlaceholder;
    const triggerButton = isComparisonMode ? (
        // Multi-model comparison trigger
        <Button
            // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            aria-label={t`${plural(selectedModelIds!.length, { one: "Comparing # model", other: "Comparing # models" })}`}
            className={cn(
                "justify-between gap-1.5",
                // When comparison mode is active, remove fixed width so it auto-sizes
                className?.includes("w-[200px]") ? className.replace("w-[200px]", "w-auto") : className,
            )}
            disabled={disabled}
            size={size}
            variant={variant}
            {...triggerProps}
        >
            <div className="flex min-w-0 flex-1 items-center gap-2">
                <MultiModelChips modelIds={selectedModelIds!} models={featureFlaggedModels} />
                <span className="text-xs font-medium tabular-nums">
                    <Plural one="1 model" other="# models" value={selectedModelIds!.length} />
                </span>
            </div>
            <CaretUpDownIcon aria-hidden="true" className="ml-1 h-3.5 w-3.5 shrink-0 opacity-40" />
        </Button>
    ) : (
        // Single model trigger (default). A combobox is not named by its content, so the label repeats it.
        <Button
            aria-label={t`Model: ${singleLabel}`}
            className={cn("justify-between", className)}
            disabled={disabled}
            size={size}
            variant={variant}
            {...triggerProps}
        >
            <div className="flex min-w-0 flex-1 items-center gap-2">
                {model && (
                    <ProviderIcon
                        className="size-3"
                        provider={model.provider || model.displayProvider || ""}
                        providerIcon={model.id.split("/", 1)[0] || model.displayProvider || ""}
                    />
                )}
                {/* The placeholder is muted in full: the button variant's faded text fails contrast on it. The design token keeps
                    it at WCAG AA in both themes (#5c5d61 on white is 6.6:1). */}
                <span className={cn("truncate", !model && "text-muted-foreground")}>{singleLabel}</span>
            </div>
            <CaretUpDownIcon aria-hidden="true" className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
    );

    if (isMobile) {
        return (
            <Drawer onOpenChange={setOpen} open={open}>
                <DrawerTrigger asChild>{triggerButton}</DrawerTrigger>
                <DrawerContent>
                    <DrawerHeader className="shrink-0">
                        <DrawerTitle>{t`Select model`}</DrawerTitle>
                    </DrawerHeader>
                    <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
                        <ModelPicker
                            favorites={favoriteModelIds}
                            footer={null}
                            hideModeFilter={textOnly}
                            initialModelId={pickerModelId}
                            initialModelIds={isComparisonMode ? selectedModelIds : undefined}
                            isAnonymous={isAnonymous}
                            models={featureFlaggedModels}
                            onMoveFavorite={swapFavorites}
                            onSelect={handleSelect}
                            onSelectMultiple={handleSelectMultiple}
                            onToggleFavorite={toggleFavorite}
                            panelClassName="h-[50vh]"
                            singleOnly={singleOnly}
                        />
                    </div>
                </DrawerContent>
            </Drawer>
        );
    }

    const modelPickerContent = (
        <ModelPicker
            favorites={favoriteModelIds}
            footer={null}
            hideModeFilter={textOnly}
            initialModelId={pickerModelId}
            initialModelIds={isComparisonMode ? selectedModelIds : undefined}
            isAnonymous={isAnonymous}
            models={featureFlaggedModels}
            onMoveFavorite={swapFavorites}
            onSelect={handleSelect}
            onSelectMultiple={handleSelectMultiple}
            onToggleFavorite={toggleFavorite}
            singleOnly={singleOnly}
        />
    );

    return (
        <Popover onOpenChange={setOpen} open={open}>
            <PopoverTrigger render={triggerButton} />
            <PopoverContent align="start" aria-label={t`Select model`} className="max-h-125 w-145 gap-0 overflow-hidden p-0" sideOffset={4}>
                {modelPickerContent}
            </PopoverContent>
        </Popover>
    );
};

export default ModelPickerButton;
