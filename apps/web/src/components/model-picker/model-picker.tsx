"use client";

import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { ProviderIcon } from "@neore/ui/components/ai-elements/provider-icon";
import {
    Command,
    CommandCollection,
    CommandEmpty,
    CommandGroup,
    CommandGroupLabel,
    CommandInput,
    CommandItem,
    CommandList,
    CommandPanel,
} from "@neore/ui/components/command";
import cn from "@neore/ui/utils/cn";
import {
    ArrowDownIcon,
    ArrowUpIcon,
    CheckIcon,
    CheckSquareIcon,
    EyeSlashIcon,
    ImageIcon,
    InfoIcon,
    LockIcon,
    MicrophoneIcon,
    SquareIcon,
    StackIcon,
    StarIcon,
    TextTIcon,
    VideoCameraIcon,
} from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import SettingsLink from "@/components/settings/settings-link";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import useModelNicknames from "@/features/chat/core/hooks/use-model-nicknames";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useBlockedCreators, withCreatorHidden, withoutCreator } from "@/hooks/use-model-filter-rules";
import { trackEvent } from "@/lib/analytics";
import { localizeModelDescription } from "@/lib/model-descriptions";

import type { ModelSort } from "./utilities";
import {
    adjacentFavorite,
    filterModelsByBlockedCreators,
    filterModelsByQuery,
    formatPricePerMillion,
    getCreatorDisplayName,
    getCreatorSlug,
    getModelCapabilities,
    getModelLabel,
    getModelMode,
    getModelModeName,
    getModelSearchText,
    groupModelsByCreator,
    initialCreatorSlug,
    sortModels,
} from "./utilities";

const getCostMultiplier = (costPer1M: number | null | undefined): string | null => {
    if (!costPer1M || costPer1M <= 0) {
        return null;
    }

    if (costPer1M >= 20) {
        return "10×";
    }

    if (costPer1M >= 8) {
        return "5×";
    }

    if (costPer1M >= 3) {
        return "3×";
    }

    if (costPer1M >= 1.5) {
        return "2×";
    }

    return null;
};

/** Display labels keyed by the stable capability label from `getModelCapabilities`. */
const CAPABILITY_DISPLAY: Record<string, MessageDescriptor> = {
    "Effort Control": msg`Effort Control`,
    Fast: msg`Fast`,
    "Image Generation": msg`Image Gen`,
    "PDF Comprehension": msg`PDF`,
    Reasoning: msg`Extended Thinking`,
    "Tool Calling": msg`Tool Calling`,
    Vision: msg`Vision`,
};

export type ModelPickerTab = "all" | "starred";
export type ModelPickerSelectionMode = "single" | "parallel";
export type ModelModeFilter = "text" | "image" | "video" | "speech-to-text" | null;

export interface ModelPickerProps {
    /** Optional initial mode filter */
    defaultModeFilter?: ModelModeFilter;
    defaultTab?: ModelPickerTab;
    /** Starred model ids (controlled from outside — e.g. user settings) */
    favorites?: string[];
    footer: ReactNode;
    /** Hide the mode filter toggles */
    hideModeFilter?: boolean;
    initialModelId?: string;
    initialModelIds?: string[];
    /** When true, disables model selection and shows an upgrade banner */
    isAnonymous?: boolean;
    /** Optional filtered model list — defaults to feature-flagged gateway models when not provided */
    models?: GatewayModel[];

    /**
     * Moves the first favorite onto the second's place in the stored order. Enables the move buttons on the starred tab.
     * Resolves once the new order is saved, and rejects if the save fails and the order rolls back.
     */
    onMoveFavorite?: (movedId: string, targetId: string) => void | Promise<void>;
    onSelect?: (modelId: string) => void;
    onSelectMultiple?: (modelIds: string[]) => void;
    /** Called when the user stars/un-stars a model */
    onToggleFavorite?: (modelId: string, isFavorite: boolean) => void;
    panelClassName?: string;
    /** Hides the Parallel tab: a caller that takes one model has nothing to do with a multi-selection. */
    singleOnly?: boolean;
}

interface ModelItem {
    label: string;
    model: GatewayModel;
    value: string;
}

interface ModelGroup {
    isFavorite?: boolean;
    items: ModelItem[];
    value: string;
}

// ─── Stable rows ──────────────────────────────────────────────────────────────
// A search keystroke rebuilds the filtered list. The row and group objects are reused for a model (and a group with
// the same rows) that is still there, so the memoized groups and rows below re-render only where a match changed.

const itemsByModel = new WeakMap<GatewayModel, ModelItem>();

/** The row for a model, reused while its label (which a nickname can change) is the same. */
const stableModelItem = (model: GatewayModel, label: string): ModelItem => {
    const previous = itemsByModel.get(model);

    if (previous?.label === label) {
        return previous;
    }

    const item: ModelItem = { label, model, value: model.id };

    itemsByModel.set(model, item);

    return item;
};

/**
 * The last group built with each first row, per picker: a group is reused while its label, kind and rows are the
 * same. Complete and search-filtered groups keep separate caches, as do separate pickers: a search rebuilds the
 * complete groups too, and a shared entry would let one group evict an unchanged one that starts with the same row.
 * Renders only read the caches; a layout effect records what was committed.
 */
type GroupCache = WeakMap<ModelItem, ModelGroup>;

const stableModelGroup = (groupsByFirstItem: GroupCache, value: string, items: ModelItem[], isFavorite: boolean): ModelGroup => {
    const [first] = items;
    const previous = first ? groupsByFirstItem.get(first) : undefined;

    if (
        previous &&
        previous.value === value &&
        Boolean(previous.isFavorite) === isFavorite &&
        previous.items.length === items.length &&
        previous.items.every((item: ModelItem, index: number) => item === items[index])
    ) {
        return previous;
    }

    return isFavorite ? { isFavorite: true, items, value } : { items, value };
};

/** Records the groups a committed render showed; a render React abandons leaves the cache as it was. */
const rememberGroups = (groupsByFirstItem: GroupCache, groups: ModelGroup[]): void => {
    for (const group of groups) {
        const [first] = group.items;

        if (first) {
            groupsByFirstItem.set(first, group);
        }
    }
};

// ─── Detail Panel ─────────────────────────────────────────────────────────────

const ModelDetailPanel = memo<{ displayName: string; model: GatewayModel }>(({ displayName, model }) => {
    const { i18n } = useLingui();
    const displayCapability = (label: string): string => {
        const descriptor = CAPABILITY_DISPLAY[label];

        return descriptor ? i18n._(descriptor) : label;
    };
    const creatorSlug = getCreatorSlug(model);
    const creatorName = getCreatorDisplayName(creatorSlug);
    const capabilities = getModelCapabilities(model);

    // Provider display
    const providerDisplay = model.displayProvider ?? creatorName;
    // Developer: fall back to creator
    const developerDisplay = creatorName;

    return (
        <div className="flex w-full flex-col overflow-y-auto">
            {/* Header */}
            <div className="flex items-center gap-3 p-4 pb-3">
                <ProviderIcon className="size-8 shrink-0" provider={model.provider || model.displayProvider || ""} providerIcon={creatorSlug} />
                <div className="min-w-0">
                    <p className="text-foreground truncate text-[13px] leading-snug font-semibold">{displayName}</p>
                    <p className="text-muted-foreground text-[11px]">{developerDisplay}</p>
                </div>
            </div>

            {/* Description */}
            {model.desc ? (
                <div className="border-border/40 border-t px-4 py-3">
                    <p className="text-muted-foreground mb-1.5 font-mono text-[11px]">
                        <Trans>Description</Trans>
                    </p>
                    <p className="text-muted-foreground text-[11.5px] leading-relaxed">
                        {localizeModelDescription(model.desc, (descriptor) => i18n._(descriptor))}
                    </p>
                </div>
            ) : null}

            {/* Features */}
            {capabilities.length > 0 ? (
                <div className="border-border/40 border-t px-4 py-3">
                    <p className="text-muted-foreground mb-1.5 font-mono text-[11px]">
                        <Trans>Features</Trans>
                    </p>
                    <div className="flex flex-wrap gap-1">
                        {capabilities.map((cap) => (
                            <span
                                className="surface-well text-muted-foreground inline-flex h-5 items-center rounded-md px-1.5 text-[10px] font-medium"
                                key={cap.label}
                            >
                                {displayCapability(cap.label)}
                            </span>
                        ))}
                    </div>
                </div>
            ) : null}

            {/* Pricing — absent means unknown, not free */}
            {model.pricing ? (
                <div className="border-border/40 border-t px-4 py-3">
                    <p className="text-muted-foreground mb-1.5 font-mono text-[11px]">
                        <Trans>Price per 1M tokens</Trans>
                    </p>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11.5px]">
                        <dt className="text-muted-foreground">
                            <Trans>Input</Trans>
                        </dt>
                        <dd className="text-foreground text-right font-medium tabular-nums">{formatPricePerMillion(model.pricing.input_per_million)}</dd>
                        <dt className="text-muted-foreground">
                            <Trans>Output</Trans>
                        </dt>
                        <dd className="text-foreground text-right font-medium tabular-nums">{formatPricePerMillion(model.pricing.output_per_million)}</dd>
                        {model.pricing.cached_input_per_million === undefined ? null : (
                            <>
                                <dt className="text-muted-foreground">
                                    <Trans>Cached input</Trans>
                                </dt>
                                <dd className="text-foreground text-right font-medium tabular-nums">
                                    {formatPricePerMillion(model.pricing.cached_input_per_million)}
                                </dd>
                            </>
                        )}
                    </dl>
                </div>
            ) : null}

            {/* Metadata */}
            <div className="border-border/40 border-t px-4 py-3">
                <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                    <div>
                        <p className="text-muted-foreground mb-0.5 font-mono text-[11px]">
                            <Trans>Provider</Trans>
                        </p>
                        <p className="text-foreground text-[11.5px] font-medium">{providerDisplay}</p>
                    </div>
                    <div>
                        <p className="text-muted-foreground mb-0.5 font-mono text-[11px]">
                            <Trans>Developer</Trans>
                        </p>
                        <p className="text-foreground text-[11.5px] font-medium">{developerDisplay}</p>
                    </div>
                </div>
            </div>
        </div>
    );
});

// ─── Provider Sidebar Button ──────────────────────────────────────────────────

const ProviderSidebarButton = memo<{
    icon: ReactNode;
    isSelected: boolean;
    label: string;
    onClick: () => void;
    showBorder?: boolean;
}>(({ icon, isSelected, label, onClick, showBorder = false }) => (
    <button
        className={cn(
            "relative flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors duration-150",
            showBorder && "mb-0.5 border-b pb-2",
            isSelected
                ? "text-foreground before:bg-primary-text before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:rounded-full"
                : "text-muted-foreground hover:text-foreground",
        )}
        onClick={onClick}
        type="button"
    >
        <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
            {icon}
        </span>
        <span className={cn("truncate text-[12px]", isSelected ? "font-medium" : "font-normal")}>{label}</span>
    </button>
));

// ─── Model Row ────────────────────────────────────────────────────────────────

// ─── Provider Sidebar Item ─────────────────────────────────────────────────────
// Memoized wrapper so that each item creates stable onClick and icon references

const ProviderSidebarItem = memo<{
    isSelected: boolean;
    name: string;
    onSelect: (slug: string) => void;
    slug: string;
}>(({ isSelected, name, onSelect, slug }) => {
    const handleClick = () => onSelect(slug);
    const icon = <ProviderIcon className="size-3.5" provider={name} providerIcon={slug} />;

    return <ProviderSidebarButton icon={icon} isSelected={isSelected} label={name} onClick={handleClick} />;
});

// ─── Model Row ────────────────────────────────────────────────────────────────

const ModelItemContent = memo<{
    isSelected: boolean;
    label: string;
    model: GatewayModel;
    selectionMode: ModelPickerSelectionMode;
}>(({ isSelected, label, model, selectionMode }) => {
    const { i18n, t } = useLingui();
    const costMultiplier = getCostMultiplier(model.pricing?.input_per_million);

    return (
        <div className="flex min-w-0 flex-1 items-center gap-2">
            {/* Name + badges */}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="truncate text-[13px] leading-none font-medium">{label}</span>
                    {model.isPremium ? (
                        <span className="shrink-0 rounded-[3px] bg-amber-500/15 px-1 py-0 text-[9px] font-semibold tracking-wide text-amber-800 uppercase dark:bg-amber-400/15 dark:text-amber-400">
                            <Trans>Pro</Trans>
                        </span>
                    ) : null}
                    {costMultiplier && model.pricing ? (
                        <span
                            className="text-muted-foreground shrink-0 text-[10px] tabular-nums"
                            title={t`${formatPricePerMillion(model.pricing.input_per_million)} input, ${formatPricePerMillion(model.pricing.output_per_million)} output per 1M tokens`}
                        >
                            {costMultiplier}
                        </span>
                    ) : null}
                    {model.isNew ? (
                        <span className="shrink-0 rounded-[3px] bg-emerald-500/12 px-1 py-0 text-[9px] font-semibold tracking-wide text-emerald-800 uppercase dark:bg-emerald-400/15 dark:text-emerald-400">
                            <Trans>New</Trans>
                        </span>
                    ) : null}
                </div>
                {model.desc ? (
                    <span className="text-muted-foreground truncate text-[11px] leading-none">
                        {localizeModelDescription(model.desc, (descriptor) => i18n._(descriptor))}
                    </span>
                ) : null}
            </div>

            {selectionMode === "single" ? (
                <span className="ml-0.5 flex size-3.5 shrink-0 items-center justify-center">
                    {isSelected ? <CheckIcon className="text-primary-text size-3.5" /> : null}
                </span>
            ) : null}
        </div>
    );
});

// ─── Model Item Actions ───────────────────────────────────────────────────────
// Rendered beside the option, not inside it, and hidden from assistive technology: a listbox may only own options, so
// these pointer controls cannot be part of its accessibility tree. Keyboard and screen-reader users reach the same
// actions through the shortcuts on the search field (see `handleActionShortcut` in ModelPicker).

const ModelItemActions = memo<{
    /** Only set while the starred order can be changed; the buttons are hidden otherwise. */
    canMoveDown?: boolean;
    canMoveUp?: boolean;
    isFavorite: boolean;
    isInfoActive: boolean;
    label: string;
    modelId: string;
    onInfo: (modelId: string) => void;
    onInfoLeave: () => void;
    onMove?: (modelId: string, delta: -1 | 1) => void;
    onToggleFavorite: (modelId: string, setFavorite: boolean) => void;
}>(({ canMoveDown, canMoveUp, isFavorite, isInfoActive, label, modelId, onInfo, onInfoLeave, onMove, onToggleFavorite }) => {
    const { t } = useLingui();

    return (
        <div aria-hidden="true" className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-0.5">
            <button
                aria-label={isFavorite ? t`Remove from starred` : t`Add to starred`}
                className={cn(
                    "rounded p-1 transition-all duration-100",
                    isFavorite ? "text-amber-400 opacity-100" : "text-muted-foreground opacity-0 group-hover/row:opacity-100 hover:text-amber-400",
                )}
                onClick={() => onToggleFavorite(modelId, !isFavorite)}
                tabIndex={-1}
                type="button"
            >
                <StarIcon className="size-3.5" weight={isFavorite ? "fill" : "regular"} />
            </button>
            {onMove ? (
                <>
                    <button
                        aria-label={t`Move ${label} up in starred`}
                        className="text-muted-foreground hover:text-foreground rounded p-1 disabled:opacity-30"
                        data-move-delta={-1}
                        data-move-id={modelId}
                        disabled={!canMoveUp}
                        onClick={() => onMove(modelId, -1)}
                        tabIndex={-1}
                        type="button"
                    >
                        <ArrowUpIcon aria-hidden="true" className="size-3.5" />
                    </button>
                    <button
                        aria-label={t`Move ${label} down in starred`}
                        className="text-muted-foreground hover:text-foreground rounded p-1 disabled:opacity-30"
                        data-move-delta={1}
                        data-move-id={modelId}
                        disabled={!canMoveDown}
                        onClick={() => onMove(modelId, 1)}
                        tabIndex={-1}
                        type="button"
                    >
                        <ArrowDownIcon aria-hidden="true" className="size-3.5" />
                    </button>
                </>
            ) : null}
            <button
                aria-label={t`Model info`}
                className={cn(
                    "rounded p-1 transition-all duration-100",
                    isInfoActive ? "text-foreground opacity-100" : "text-muted-foreground hover:text-foreground hover:opacity-100!",
                )}
                onClick={() => onInfo(modelId)}
                onMouseEnter={() => onInfo(modelId)}
                onMouseLeave={onInfoLeave}
                tabIndex={-1}
                type="button"
            >
                <InfoIcon className="size-3.5" />
            </button>
        </div>
    );
});

// ─── Model Row ────────────────────────────────────────────────────────────────
// Memoized on the (stable) row object and its own flags: a search keystroke re-renders only rows whose state changed.

const ModelRow = memo<{
    anchorMode: string | null;
    canMoveDown: boolean;
    canMoveUp: boolean;
    canSignUp: boolean;
    isFavorite: boolean;
    isInfoActive: boolean;
    isLockedForAnonymous: boolean;
    isParallelSelected: boolean;
    isSelected: boolean;
    item: ModelItem;
    onInfo: (modelId: string) => void;
    onInfoLeave: () => void;
    /** Only set while this row's place in the starred order can be changed. */
    onMove?: (modelId: string, delta: -1 | 1) => void;
    onSelectModel: (modelId: string) => void;
    parallelMaxReached: boolean;
    selectionMode: ModelPickerSelectionMode;
    showProviderIcon: boolean;
    toggleFavorite: (id: string, isFavorite: boolean) => void;
}>(
    ({
        anchorMode,
        canMoveDown,
        canMoveUp,
        canSignUp,
        isFavorite,
        isInfoActive,
        isLockedForAnonymous,
        isParallelSelected,
        isSelected,
        item,
        onInfo,
        onInfoLeave,
        onMove,
        onSelectModel,
        parallelMaxReached,
        selectionMode,
        showProviderIcon,
        toggleFavorite,
    }) => {
        const { t } = useLingui();
        // A model is type-locked when a different mode is already anchored via the first selection
        const isTypeMismatch = selectionMode === "parallel" && anchorMode !== null && getModelMode(item.model) !== anchorMode && !isParallelSelected;
        const isDisabled = isLockedForAnonymous || (selectionMode === "parallel" && ((parallelMaxReached && !isParallelSelected) || isTypeMismatch));

        let stateClassName = "";
        let lockedTitle: string | undefined;

        if (isLockedForAnonymous) {
            stateClassName = "cursor-not-allowed opacity-40";
            lockedTitle = canSignUp ? t`Sign up to unlock all models` : t`Sign in to unlock all models`;
        } else if (isTypeMismatch) {
            stateClassName = "cursor-not-allowed opacity-25";
            lockedTitle = t`Only ${getModelModeName(anchorMode!)} models can be compared. Clear selection to switch types.`;
        } else if (isDisabled) {
            stateClassName = "cursor-not-allowed opacity-40";
        }

        let parallelIndicator: ReactNode;

        if (isTypeMismatch) {
            parallelIndicator = <LockIcon className="text-muted-foreground size-4" />;
        } else if (isParallelSelected) {
            parallelIndicator = <CheckSquareIcon className="text-primary-text size-4" />;
        } else {
            parallelIndicator = <SquareIcon className={cn("size-4", isDisabled ? "text-muted-foreground/20" : "text-muted-foreground")} />;
        }

        return (
            <div className={cn("group/row relative mx-1.5", stateClassName)}>
                <CommandItem
                    aria-disabled={isDisabled || undefined}
                    className={cn(
                        "data-highlighted:bg-surface-row-hover data-highlighted:text-foreground flex-row items-center! rounded-lg py-2 pl-2 transition-colors duration-100",
                        onMove ? "pr-26" : "pr-14",
                        isSelected && selectionMode === "single" ? "bg-surface-row-active surface-edge" : "",
                        isParallelSelected && selectionMode === "parallel" ? "bg-surface-row-active" : "",
                    )}
                    data-model-id={item.model.id}
                    onClick={(e: React.MouseEvent & { preventBaseUIHandler?: () => void }) => {
                        e.preventBaseUIHandler?.();

                        if (isLockedForAnonymous) {
                            trackEvent("signup_wall_shown", { trigger: "model_picker" });
                        }

                        if (!isDisabled) {
                            onSelectModel(item.model.id);
                        }
                    }}
                    title={lockedTitle}
                    value={item.value}
                >
                    {/* Anonymous lock icon */}
                    {isLockedForAnonymous ? (
                        <span className="mr-2 flex shrink-0 items-center justify-center">
                            <LockIcon className="text-muted-foreground size-4" />
                        </span>
                    ) : null}

                    {/* Parallel checkbox / lock */}
                    {!isLockedForAnonymous && selectionMode === "parallel" ? (
                        <span className="mr-2 flex shrink-0 items-center justify-center">{parallelIndicator}</span>
                    ) : null}

                    {/* Provider icon — only shown on starred tab */}
                    {showProviderIcon ? (
                        <ProviderIcon
                            className="mr-2 size-5 shrink-0"
                            provider={item.model.provider || item.model.displayProvider || ""}
                            providerIcon={item.model.id.split("/", 1)[0] || item.model.displayProvider || ""}
                        />
                    ) : null}

                    <ModelItemContent isSelected={isSelected} label={item.label} model={item.model} selectionMode={selectionMode} />
                </CommandItem>
                <ModelItemActions
                    canMoveDown={canMoveDown}
                    canMoveUp={canMoveUp}
                    isFavorite={isFavorite}
                    isInfoActive={isInfoActive}
                    label={item.label}
                    modelId={item.model.id}
                    onInfo={onInfo}
                    onInfoLeave={onInfoLeave}
                    onMove={onMove}
                    onToggleFavorite={toggleFavorite}
                />
            </div>
        );
    },
);

// ─── Model Group ──────────────────────────────────────────────────────────────

const ModelGroupRenderer = memo<{
    anchorMode: string | null;
    /** Whether a guest may be offered sign-up (registration open, or an invitation in the URL). */
    canSignUp?: boolean;
    group: ModelGroup;
    infoModelId?: string;
    isAnonymous?: boolean;
    isFavorite: (id: string) => boolean;
    onInfo: (modelId: string) => void;
    onInfoLeave: () => void;
    onSelectModel: (modelId: string) => void;
    parallelMaxReached: boolean;
    parallelSelectedIds: Set<string>;
    /** The starred list in screen order, and how to move one favorite. Unset when the order is not editable. */
    reorder?: { ids: string[]; move: (modelId: string, delta: -1 | 1) => void };
    selectedModelId?: string;
    selectionMode: ModelPickerSelectionMode;
    showGroupLabel?: boolean;
    showProviderIcon?: boolean;
    toggleFavorite: (id: string, isFavorite: boolean) => void;
}>(
    ({
        anchorMode,
        canSignUp = true,
        group,
        infoModelId,
        isAnonymous = false,
        isFavorite,
        onInfo,
        onInfoLeave,
        onSelectModel,
        parallelMaxReached,
        parallelSelectedIds,
        reorder,
        selectedModelId,
        selectionMode,
        showGroupLabel = true,
        showProviderIcon = false,
        toggleFavorite,
    }) => (
        <CommandGroup items={group.items}>
            {showGroupLabel ? <CommandGroupLabel className="text-muted-foreground px-3 pt-3 pb-0.5 font-mono text-xs">{group.value}</CommandGroupLabel> : null}
            <CommandCollection>
                {(item: ModelItem) => {
                    const isParallelSelected = parallelSelectedIds.has(item.model.id);
                    const position = reorder ? reorder.ids.indexOf(item.model.id) : -1;

                    return (
                        <ModelRow
                            anchorMode={anchorMode}
                            canMoveDown={position !== -1 && position < (reorder?.ids.length ?? 0) - 1}
                            canMoveUp={position > 0}
                            canSignUp={canSignUp}
                            isFavorite={isFavorite(item.model.id)}
                            isInfoActive={infoModelId === item.model.id}
                            isLockedForAnonymous={isAnonymous && item.model.id !== selectedModelId}
                            isParallelSelected={isParallelSelected}
                            isSelected={selectionMode === "parallel" ? isParallelSelected : selectedModelId === item.value}
                            item={item}
                            key={item.value}
                            onInfo={onInfo}
                            onInfoLeave={onInfoLeave}
                            onMove={reorder && position !== -1 ? reorder.move : undefined}
                            onSelectModel={onSelectModel}
                            parallelMaxReached={parallelMaxReached}
                            selectionMode={selectionMode}
                            showProviderIcon={showProviderIcon}
                            toggleFavorite={toggleFavorite}
                        />
                    );
                }}
            </CommandCollection>
        </CommandGroup>
    ),
);

// ─── Main ─────────────────────────────────────────────────────────────────────

const MAX_PARALLEL = 6;

// Stable icon for the "All providers" sidebar button. Module-level rather than a
// `useMemo` with an empty dependency array, which is not a stability guarantee.
const ALL_PROVIDERS_ICON = <StackIcon className="size-3.5" />;

// Module-level so the default never mints a new array identity per render.
const NO_FAVORITES: string[] = [];

const ModelPicker: FC<ModelPickerProps> = ({
    defaultModeFilter = null,
    defaultTab = "starred",
    favorites = NO_FAVORITES,
    footer,
    hideModeFilter = false,
    initialModelId,
    initialModelIds,
    isAnonymous = false,
    models: modelsProp,
    onMoveFavorite,
    onSelect,
    onSelectMultiple,
    onToggleFavorite,
    panelClassName,
    singleOnly = false,
}) => {
    const { i18n, t } = useLingui();
    // Under invite-only a guest is pointed at sign-in, not sign-up, unless the URL carries an invitation.
    const { canSignUp, signUpHref } = useInviteOnly();

    // Use provided models list or fall back to the feature-flagged gateway models
    const featureFlaggedModels = useFeatureFlaggedModels({ applyUserOverrides: true });
    const { blockedCreators, isLoaded: isRulesLoaded, setBlockedCreators } = useBlockedCreators();
    const { nicknames } = useModelNicknames();
    const { data: sessionData } = useAuthSession();
    // Hiding writes the account's filter rules, so it is offered to signed-in users only.
    const isSignedIn = Boolean(sessionData?.user?.id);
    const sourceModels = useMemo(
        () => filterModelsByBlockedCreators(modelsProp ?? featureFlaggedModels, blockedCreators),
        [blockedCreators, modelsProp, featureFlaggedModels],
    );

    // Compute provider sidebar info from the current source models
    const creatorInfo = useMemo<{ name: string; slug: string }[]>(() => {
        const seen = new Set<string>();
        const creators: { name: string; slug: string }[] = [];

        for (const m of sourceModels) {
            const slug = getCreatorSlug(m);

            if (slug && !seen.has(slug)) {
                seen.add(slug);
                creators.push({ name: getCreatorDisplayName(slug), slug });
            }
        }

        return creators.toSorted((a, b) => a.name.localeCompare(b.name));
    }, [sourceModels]);

    const [selectedModelId, setSelectedModelId] = useState<string | undefined>(initialModelId);
    const [parallelSelectedIds, setParallelSelectedIds] = useState<Set<string>>(() => new Set(initialModelIds));
    const [searchQuery, setSearchQuery] = useState("");
    const [groupCaches] = useState(() => {
        return { complete: new WeakMap() as GroupCache, filtered: new WeakMap() as GroupCache };
    });
    // Read out after a starred move, so a screen-reader user hears the result and the model's new place.
    const [moveAnnouncement, setMoveAnnouncement] = useState("");
    // The tab is chosen once, as the picker opens. With no starred model the Starred tab can list (a saved id the catalog no longer has, or the
    // opening mode filter hides, shows nothing) it would open empty, and a search there only looks through stars. Favorites load with the
    // settings, before the picker can be opened, and a person who beat them is one click from Starred.
    const [activeTab, setActiveTab] = useState<ModelPickerTab>(() => {
        if (defaultTab !== "starred") {
            return defaultTab;
        }

        // Until the saved filters are read, a hidden creator's models still look listable: a star that turns out to be hidden
        // would leave Starred empty, so the tab waits for the filters and opens on All models without them.
        if (!isRulesLoaded) {
            return "all";
        }

        const saved = new Set(favorites);
        const canList = sourceModels.some((model) => saved.has(model.id) && (defaultModeFilter === null || getModelMode(model) === defaultModeFilter));

        return canList ? "starred" : "all";
    });
    const [selectionMode, setSelectionMode] = useState<ModelPickerSelectionMode>(() => ((initialModelIds?.length ?? 0) > 0 ? "parallel" : "single"));
    const [infoModelId, setInfoModelId] = useState<string | undefined>();
    const [modeFilter, setModeFilter] = useState<ModelModeFilter>(defaultModeFilter);
    const [sort, setSort] = useState<ModelSort>("default");

    const pickerRef = useRef<HTMLDivElement>(null);
    // The arrow that moved a favorite, so focus can follow the row after the list reorders.
    const [pendingMoveFocus, setPendingMoveFocus] = useState<{ before: string; delta: -1 | 1; modelId: string } | undefined>(undefined);
    const onSelectRef = useRef(onSelect);
    const onSelectMultipleRef = useRef(onSelectMultiple);

    // Update callback refs after render to keep them fresh without mutating during render
    useLayoutEffect(() => {
        onSelectRef.current = onSelect;
        onSelectMultipleRef.current = onSelectMultiple;
    });

    const favoriteModelIds = favorites;
    const isFavorite = useCallback((id: string) => favorites.includes(id), [favorites]);

    // `undefined` until the user picks a creator or "All": the scope then follows the selected model's creator, so it
    // waits for the model to arrive in the list and clears itself when that creator is hidden.
    const [chosenProvider, setChosenProvider] = useState<string | null | undefined>(undefined);
    // The creator of the selected model scopes the list at the start, but only when that creator has models of the type the
    // picker shows: otherwise the list would open empty while other creators have some.
    const openingCreator = chosenProvider === undefined ? initialCreatorSlug(sourceModels, initialModelId) : null;
    const openingCreatorListsModels =
        openingCreator !== null &&
        sourceModels.some((model) => getCreatorSlug(model) === openingCreator && (modeFilter === null || getModelMode(model) === modeFilter));
    const openingProvider = openingCreatorListsModels ? openingCreator : null;
    const selectedProvider = chosenProvider === undefined ? openingProvider : chosenProvider;

    const toggleFavorite = useCallback((id: string, setFavorite: boolean) => onToggleFavorite?.(id, setFavorite), [onToggleFavorite]);

    const handleModelSelect = useCallback(
        (modelId: string) => {
            if (selectionMode === "parallel") {
                setParallelSelectedIds((previous) => {
                    const next = new Set(previous);

                    if (next.has(modelId)) {
                        next.delete(modelId);
                    } else if (next.size < MAX_PARALLEL) {
                        next.add(modelId);
                    }

                    return next;
                });
            } else {
                setSelectedModelId(modelId);
                onSelectRef.current?.(modelId);
            }
        },
        [selectionMode],
    );

    const infoCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const cancelInfoClose = useCallback(() => {
        if (!infoCloseTimer.current) {
            return;
        }

        clearTimeout(infoCloseTimer.current);
        infoCloseTimer.current = null;
    }, []);

    const scheduleInfoClose = useCallback(() => {
        cancelInfoClose();
        infoCloseTimer.current = setTimeout(setInfoModelId, 200, undefined);
    }, [cancelInfoClose]);

    const handleInfo = useCallback(
        (modelId: string) => {
            cancelInfoClose();
            setInfoModelId(modelId);
        },
        [cancelInfoClose],
    );

    const handleProviderSelect = useCallback((slug: string | null) => {
        setChosenProvider(slug);
        setSearchQuery("");
    }, []);

    // Stable callback for selecting "All" (null slug) — avoids inline arrow in JSX
    const handleProviderSelectAll = useCallback(() => handleProviderSelect(null), [handleProviderSelect]);

    // Hides a lab through the same `modelFilterRules` the filters page edits, so the picker
    // and the page cannot disagree. Hide and Undo each change only their own lab, against the
    // current rules, so an earlier Undo never unhides a later hide.
    const handleHideCreator = useCallback(
        async (slug: string, name: string) => {
            if (selectedProvider === slug) {
                handleProviderSelectAll();
            }

            try {
                await setBlockedCreators((current) => withCreatorHidden(current, slug));
            } catch {
                toast.error(t`Failed to update filter rules`);

                return;
            }

            toast(t`${name} hidden from the model picker`, {
                action: {
                    label: t`Undo`,
                    onClick: () => {
                        setBlockedCreators((current) => withoutCreator(current, slug)).catch(() => toast.error(t`Failed to update filter rules`));
                    },
                },
                description: <SettingsLink tab="chat-model-filters">{t`Manage hidden labs`}</SettingsLink>,
            });
        },
        [handleProviderSelectAll, selectedProvider, setBlockedCreators, t],
    );

    const handleTabChange = useCallback((tab: ModelPickerTab) => {
        setActiveTab(tab);
        // Starred shows no scope, so leaving it keeps the opening scope; a creator the user picked is cleared.
        setChosenProvider((current) => (current === undefined ? undefined : null));
        setSearchQuery("");
        setInfoModelId(undefined);
    }, []);

    const handleSelectionModeChange = useCallback((mode: ModelPickerSelectionMode) => {
        setSelectionMode(mode);
        setInfoModelId(undefined);

        if (mode === "single") {
            setParallelSelectedIds(new Set());
        }
    }, []);

    const { favoriteModels, regularModels } = useMemo(() => {
        const favoriteIdsSet = new Set(favoriteModelIds);
        const favoriteEntries: GatewayModel[] = [];
        const regulars: GatewayModel[] = [];
        const hasSearchQuery = searchQuery.trim().length > 0;
        const isFilterByProvider = !hasSearchQuery && selectedProvider !== null && activeTab === "all";

        for (const model of sourceModels) {
            if (activeTab === "starred" && !favoriteIdsSet.has(model.id)) {
                continue;
            }

            if (isFilterByProvider && getCreatorSlug(model) !== selectedProvider) {
                continue;
            }

            // Filter by mode if a mode filter is active
            if (modeFilter !== null && getModelMode(model) !== modeFilter) {
                continue;
            }

            if (favoriteIdsSet.has(model.id)) {
                favoriteEntries.push(model);
            } else {
                regulars.push(model);
            }
        }

        // The user's own order (set in settings), not the catalog's.
        const favoritePosition = new Map(favoriteModelIds.map((id, index) => [id, index]));

        return {
            favoriteModels: favoriteEntries.toSorted((a, b) => (favoritePosition.get(a.id) ?? 0) - (favoritePosition.get(b.id) ?? 0)),
            regularModels: regulars,
        };
    }, [favoriteModelIds, selectedProvider, searchQuery, activeTab, sourceModels, modeFilter]);

    const groupedItems = useMemo(() => {
        const itemsFor = (models: GatewayModel[]): ModelItem[] => models.map((model: GatewayModel) => stableModelItem(model, getModelLabel(model, nicknames)));

        if (sort !== "default") {
            const listed = activeTab === "starred" ? favoriteModels : [...favoriteModels, ...regularModels];

            return [stableModelGroup(groupCaches.complete, sort, itemsFor(sortModels(listed, sort, nicknames)), false)];
        }

        if (activeTab === "starred") {
            // One group in the user's own order; grouping by creator would split it.
            return [stableModelGroup(groupCaches.complete, "starred", itemsFor(favoriteModels), true)];
        }

        const groups: ModelGroup[] = [];
        const allModels = [...favoriteModels, ...regularModels];
        const grouped = groupModelsByCreator(allModels);

        for (const [creator, creatorModels] of grouped.entries()) {
            groups.push(stableModelGroup(groupCaches.complete, creator, itemsFor(creatorModels), false));
        }

        return groups;
    }, [favoriteModels, regularModels, activeTab, sort, nicknames, groupCaches]);

    // One search text per model per locale (`i18n` is a new object on every
    // locale change), so a keystroke only runs `includes` over prebuilt strings.
    const searchTexts = useMemo(
        () =>
            new Map(
                sourceModels.map((model) => [
                    model.id,
                    getModelSearchText(
                        model,
                        localizeModelDescription(model.desc, (descriptor) => i18n._(descriptor)),
                        nicknames[model.id],
                    ),
                ]),
            ),
        [sourceModels, i18n, nicknames],
    );

    const filteredGroupedItems = useMemo(() => {
        if (!searchQuery.trim()) {
            return groupedItems;
        }

        const filtered: ModelGroup[] = [];

        for (const group of groupedItems) {
            const filteredItems = filterModelsByQuery(group.items, searchQuery, searchTexts);

            if (filteredItems.length > 0) {
                filtered.push(stableModelGroup(groupCaches.filtered, group.value, filteredItems, Boolean(group.isFavorite)));
            }
        }

        return filtered;
    }, [groupedItems, searchQuery, searchTexts, groupCaches]);

    useLayoutEffect(() => {
        rememberGroups(groupCaches.complete, groupedItems);
        rememberGroups(groupCaches.filtered, filteredGroupedItems);
    }, [groupCaches, groupedItems, filteredGroupedItems]);

    const infoModel = useMemo(() => {
        if (!infoModelId) {
            return undefined;
        }

        return sourceModels.find((m) => m.id === infoModelId);
    }, [infoModelId, sourceModels]);

    const isParallelMaxReached = parallelSelectedIds.size >= MAX_PARALLEL;
    const isShowProviderSidebar = activeTab === "all" && !searchQuery.trim();
    const isStarredEmpty = activeTab === "starred" && favoriteModels.length === 0 && !searchQuery.trim();
    const isShowGroupLabels = activeTab !== "starred" && sort === "default";

    // Moves a starred model one place and remembers which arrow did it, so focus can follow the row (see the effect below).
    // A move from the keyboard shortcut keeps focus in the search field instead.
    const moveFavorite = useCallback(
        (modelId: string, delta: -1 | 1, followFocus = true) => {
            if (!onMoveFavorite) {
                return;
            }

            const ids = favoriteModels.map((model) => model.id);
            const target = adjacentFavorite(ids, modelId, delta);

            if (target === undefined) {
                return;
            }

            const saved = onMoveFavorite(modelId, target);

            if (followFocus) {
                setPendingMoveFocus({ before: ids.join("\u{0}"), delta, modelId });
            }

            // The swap puts the model one place along, so its new position is its old index plus the step.
            const model = favoriteModels.find((entry) => entry.id === modelId);

            if (model) {
                const label = getModelLabel(model, nicknames);
                const position = ids.indexOf(modelId) + delta + 1;

                setMoveAnnouncement(t`${label} moved to position ${position} of ${ids.length} in starred`);
                // The new order shows at once but is saved later; if the save fails it rolls back, so say that instead.
                void Promise.resolve(saved).catch(() => {
                    setMoveAnnouncement(t`Could not save the new order for ${label}`);
                });
            }
        },
        [favoriteModels, nicknames, onMoveFavorite, t],
    );

    // Only the starred list in its own order can be reordered; a sort or a search would hide what the arrows mean.
    const reorder = useMemo(() => {
        if (activeTab !== "starred" || sort !== "default" || searchQuery.trim() || !onMoveFavorite) {
            return undefined;
        }

        return { ids: favoriteModels.map((model) => model.id), move: moveFavorite };
    }, [activeTab, favoriteModels, moveFavorite, onMoveFavorite, searchQuery, sort]);

    // A move reorders the keyed rows, which can drop focus from the arrow that was pressed. Put it back on that arrow,
    // or on the other arrow of the row when the pressed one is now at the list edge and disabled.
    const orderKey = reorder?.ids.join("\u{0}");

    useLayoutEffect(() => {
        // The order is not the one the move started from yet: wait for the reordered rows to commit.
        if (!pendingMoveFocus || pendingMoveFocus.before === orderKey) {
            return;
        }

        const { delta, modelId } = pendingMoveFocus;
        const arrowFor = (step: -1 | 1) =>
            pickerRef.current?.querySelector<HTMLButtonElement>(`[data-move-id="${CSS.escape(modelId)}"][data-move-delta="${CSS.escape(String(step))}"]`);
        const pressed = arrowFor(delta);
        const other = delta === -1 ? 1 : -1;
        const arrow = pressed && !pressed.disabled ? pressed : arrowFor(other);

        arrow?.focus();
        setPendingMoveFocus(undefined);
    }, [orderKey, pendingMoveFocus]);

    // The row buttons for star, move and info are pointer-only (they cannot live inside the listbox), so the same
    // actions are bound to Alt+S, Alt+Arrow and Alt+I on the highlighted row, from the search field.
    const handleActionShortcut = useCallback(
        (event: React.KeyboardEvent & { preventBaseUIHandler?: () => void }) => {
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
                return;
            }

            const modelId = pickerRef.current?.querySelector<HTMLElement>("[data-model-id][data-highlighted]")?.dataset.modelId;

            if (!modelId) {
                return;
            }

            if (event.code === "KeyS") {
                const isStarred = isFavorite(modelId);
                const model = sourceModels.find((entry) => entry.id === modelId);
                const label = model ? getModelLabel(model, nicknames) : modelId;

                toggleFavorite(modelId, !isStarred);
                setMoveAnnouncement(isStarred ? t`${label} removed from starred` : t`${label} added to starred`);
            } else if (event.code === "KeyI") {
                handleInfo(modelId);
            } else if ((event.code === "ArrowUp" || event.code === "ArrowDown") && reorder?.ids.includes(modelId)) {
                moveFavorite(modelId, event.code === "ArrowUp" ? -1 : 1, false);
            } else {
                return;
            }

            // Base UI's list navigation runs on the same ArrowUp/ArrowDown keydown; it would move the highlight to a neighbour.
            event.preventBaseUIHandler?.();
            event.preventDefault();
            event.stopPropagation();
        },
        [handleInfo, isFavorite, moveFavorite, nicknames, reorder, sourceModels, t, toggleFavorite],
    );

    // Derive the "anchor" mode from the first selected model in parallel mode.
    // All other types are locked out once a selection is made.
    const anchorMode = useMemo(() => {
        if (parallelSelectedIds.size === 0) {
            return null;
        }

        const firstId = [...parallelSelectedIds][0];
        const firstModel = sourceModels.find((m) => m.id === firstId);

        return firstModel ? getModelMode(firstModel) : null;
    }, [parallelSelectedIds, sourceModels]);

    return (
        <PopoverPrimitive.Root
            onOpenChange={(open) => {
                if (!open) {
                    setInfoModelId(undefined);
                }
            }}
            open={!!infoModel}
        >
            <div ref={pickerRef}>
                <span aria-live="polite" className="sr-only" role="status">
                    {moveAnnouncement}
                </span>
                <Command filter={() => true} items={filteredGroupedItems} onValueChange={setSearchQuery} value={searchQuery}>
                    {isAnonymous && (
                        <div className="flex items-center gap-2.5 border-b bg-amber-50 px-3 py-2.5 dark:bg-amber-950/20">
                            <LockIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                            <p className="text-[12px] leading-snug text-amber-700 dark:text-amber-300">
                                {t`Guest accounts use free models only.`}{" "}
                                {canSignUp ? (
                                    <a className="font-semibold underline underline-offset-2" href={signUpHref}>
                                        {t`Subscribe to unlock all models.`}
                                    </a>
                                ) : (
                                    <a className="font-semibold underline underline-offset-2" href="/auth/sign-in">
                                        {t`Sign in to unlock all models.`}
                                    </a>
                                )}
                            </p>
                        </div>
                    )}
                    <CommandInput
                        aria-keyshortcuts="Alt+S Alt+I Alt+ArrowUp Alt+ArrowDown"
                        onKeyDown={handleActionShortcut}
                        placeholder={t`Search models...`}
                    />

                    {/* Tab bar */}
                    <div className="flex items-center border-t">
                        <div className="flex">
                            <button
                                className={cn(
                                    "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition-colors duration-150",
                                    activeTab === "starred"
                                        ? "text-foreground border-foreground -mb-px"
                                        : "text-muted-foreground hover:text-foreground border-transparent",
                                )}
                                onClick={() => handleTabChange("starred")}
                                type="button"
                            >
                                <StarIcon
                                    className={cn("size-3", activeTab === "starred" ? "text-amber-400" : "opacity-50")}
                                    weight={activeTab === "starred" ? "fill" : "regular"}
                                />
                                {t`Starred`}
                            </button>
                            <button
                                className={cn(
                                    "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition-colors duration-150",
                                    activeTab === "all"
                                        ? "text-foreground border-foreground -mb-px"
                                        : "text-muted-foreground hover:text-foreground border-transparent",
                                )}
                                onClick={() => handleTabChange("all")}
                                type="button"
                            >
                                <StackIcon className={cn("size-3", activeTab === "all" ? "opacity-80" : "opacity-40")} />
                                {t`All models`}
                            </button>
                        </div>

                        {/* Pill toggle — hidden for anonymous users */}
                        {!isAnonymous && !singleOnly && (
                            <div className="mr-2 ml-auto">
                                <div className="surface-well flex items-center rounded-lg p-0.5">
                                    <button
                                        className={cn(
                                            "rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-[color,background-color,box-shadow] duration-150",
                                            selectionMode === "single"
                                                ? "bg-surface-row-active surface-edge text-foreground"
                                                : "text-muted-foreground hover:text-muted-foreground",
                                        )}
                                        onClick={() => handleSelectionModeChange("single")}
                                        type="button"
                                    >
                                        {t`Single`}
                                    </button>
                                    <button
                                        className={cn(
                                            "rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-[color,background-color,box-shadow] duration-150",
                                            selectionMode === "parallel"
                                                ? "bg-surface-row-active surface-edge text-foreground"
                                                : "text-muted-foreground hover:text-muted-foreground",
                                        )}
                                        onClick={() => handleSelectionModeChange("parallel")}
                                        type="button"
                                    >
                                        {t`Parallel`}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Mode filter + sort row */}
                    <div className="flex items-center gap-1 border-t px-2 py-1.5">
                        {!hideModeFilter && (
                            <>
                                <span className="text-muted-foreground mr-1 font-mono text-[11px]">{t`Type`}</span>
                                <button
                                    className={cn(
                                        "rounded-md px-2 py-1 text-[11px] font-medium transition-all duration-150",
                                        modeFilter === null
                                            ? "bg-primary/10 text-primary-text"
                                            : "text-muted-foreground hover:text-foreground hover:bg-surface-row-hover",
                                    )}
                                    onClick={() => setModeFilter(null)}
                                    type="button"
                                >
                                    {t`All`}
                                </button>
                                <button
                                    className={cn(
                                        "flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all duration-150",
                                        modeFilter === "text"
                                            ? "bg-primary/10 text-primary-text"
                                            : "text-muted-foreground hover:text-foreground hover:bg-surface-row-hover",
                                    )}
                                    onClick={() => setModeFilter("text")}
                                    type="button"
                                >
                                    <TextTIcon className="size-3" />
                                    {t`Text`}
                                </button>
                                <button
                                    className={cn(
                                        "flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all duration-150",
                                        modeFilter === "image"
                                            ? "bg-primary/10 text-primary-text"
                                            : "text-muted-foreground hover:text-foreground hover:bg-surface-row-hover",
                                    )}
                                    onClick={() => setModeFilter("image")}
                                    type="button"
                                >
                                    <ImageIcon className="size-3" />
                                    {t`Image`}
                                </button>
                                <button
                                    className={cn(
                                        "flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all duration-150",
                                        modeFilter === "video"
                                            ? "bg-primary/10 text-primary-text"
                                            : "text-muted-foreground hover:text-foreground hover:bg-surface-row-hover",
                                    )}
                                    onClick={() => setModeFilter("video")}
                                    type="button"
                                >
                                    <VideoCameraIcon className="size-3" />
                                    {t`Video`}
                                </button>
                                <button
                                    className={cn(
                                        "flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all duration-150",
                                        modeFilter === "speech-to-text"
                                            ? "bg-primary/10 text-primary-text"
                                            : "text-muted-foreground hover:text-foreground hover:bg-surface-row-hover",
                                    )}
                                    onClick={() => setModeFilter("speech-to-text")}
                                    type="button"
                                >
                                    <MicrophoneIcon className="size-3" />
                                    {t`Audio`}
                                </button>
                            </>
                        )}
                        <select
                            aria-label={t`Sort models`}
                            className="text-muted-foreground hover:text-foreground focus-visible:outline-ring surface-well ml-auto rounded-lg px-1.5 py-1 text-[11px] font-medium focus-visible:outline-2"
                            onChange={(event) => setSort(event.target.value as ModelSort)}
                            onKeyDown={(event) => event.stopPropagation()}
                            value={sort}
                        >
                            <option value="default">{t`Default order`}</option>
                            <option value="name">{t`Name (A to Z)`}</option>
                            <option value="new">{t`New first`}</option>
                            <option value="price-asc">{t`Price: low to high`}</option>
                            <option value="price-desc">{t`Price: high to low`}</option>
                        </select>
                    </div>

                    <CommandPanel className={cn("flex h-60 flex-row overflow-hidden rounded-none", panelClassName)}>
                        {/* Provider sidebar */}
                        {isShowProviderSidebar ? (
                            <div className="border-border/50 flex w-30 shrink-0 flex-col overflow-y-auto border-r pt-1.5 pb-1">
                                <ProviderSidebarButton
                                    icon={ALL_PROVIDERS_ICON}
                                    isSelected={selectedProvider === null}
                                    label={t`All`}
                                    onClick={handleProviderSelectAll}
                                    showBorder
                                />
                                {creatorInfo.map(({ name, slug }) => (
                                    <div className="group/lab relative flex" key={slug}>
                                        <ProviderSidebarItem isSelected={selectedProvider === slug} name={name} onSelect={handleProviderSelect} slug={slug} />
                                        {isSignedIn && isRulesLoaded ? (
                                            <button
                                                aria-label={t`Hide ${name} from model picker`}
                                                className="text-muted-foreground hover:text-foreground focus-visible:outline-ring absolute top-1/2 right-1 -translate-y-1/2 rounded p-1 opacity-0 transition-opacity group-hover/lab:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 pointer-coarse:opacity-100"
                                                onClick={() => handleHideCreator(slug, name)}
                                                type="button"
                                            >
                                                <EyeSlashIcon aria-hidden="true" className="size-3" />
                                            </button>
                                        ) : null}
                                    </div>
                                ))}
                            </div>
                        ) : null}

                        {/* Model list */}
                        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                            <CommandEmpty className="not-empty:size-full">
                                {isStarredEmpty ? (
                                    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
                                        <div className="border-border/30 flex size-10 items-center justify-center rounded-xl border">
                                            <StarIcon className="text-muted-foreground size-4" />
                                        </div>
                                        <div>
                                            <p className="text-foreground/80 text-sm font-medium">{t`No starred models`}</p>
                                            <p className="text-muted-foreground mt-1 text-[11.5px] leading-relaxed">
                                                {t`Click ★ on any model in All models to add it here.`}
                                            </p>
                                        </div>
                                    </div>
                                ) : (
                                    t`No models found.`
                                )}
                            </CommandEmpty>
                            <CommandList className="py-1.5">
                                {filteredGroupedItems.map((group) => (
                                    <ModelGroupRenderer
                                        anchorMode={selectionMode === "parallel" ? anchorMode : null}
                                        canSignUp={canSignUp}
                                        group={group}
                                        infoModelId={infoModelId}
                                        isAnonymous={isAnonymous}
                                        isFavorite={isFavorite}
                                        key={`${activeTab}-${group.value}`}
                                        onInfo={handleInfo}
                                        onInfoLeave={scheduleInfoClose}
                                        onSelectModel={handleModelSelect}
                                        parallelMaxReached={isParallelMaxReached}
                                        parallelSelectedIds={parallelSelectedIds}
                                        reorder={reorder}
                                        selectedModelId={selectedModelId}
                                        selectionMode={selectionMode}
                                        showGroupLabel={isShowGroupLabels}
                                        showProviderIcon={activeTab === "starred" || sort !== "default"}
                                        toggleFavorite={toggleFavorite}
                                    />
                                ))}
                            </CommandList>
                        </div>
                    </CommandPanel>

                    {/* Parallel footer */}
                    {selectionMode === "parallel" ? (
                        <div className="border-border/40 flex items-center justify-between border-t px-3 py-2">
                            <div className="flex flex-col gap-0.5">
                                <span className={cn("text-[11.5px]", isParallelMaxReached ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")}>
                                    {isParallelMaxReached
                                        ? t`Maximum ${MAX_PARALLEL} models reached`
                                        : t`${parallelSelectedIds.size} of ${MAX_PARALLEL} selected`}
                                </span>
                                {anchorMode ? (
                                    <span className="text-muted-foreground flex items-center gap-1 text-[10px]">
                                        <LockIcon className="size-2.5" />
                                        {t`Locked to ${getModelModeName(anchorMode)} models`}
                                    </span>
                                ) : null}
                            </div>
                            <button
                                className={cn(
                                    "rounded-md px-3 py-1 text-[12px] font-medium transition-colors duration-100",
                                    parallelSelectedIds.size > 0
                                        ? "bg-primary text-primary-foreground hover:bg-primary/90"
                                        : "text-muted-foreground cursor-not-allowed",
                                )}
                                disabled={parallelSelectedIds.size === 0}
                                onClick={() => {
                                    onSelectMultipleRef.current?.([...parallelSelectedIds]);
                                }}
                                type="button"
                            >
                                {t`Confirm`}
                            </button>
                        </div>
                    ) : null}

                    {footer}
                </Command>
            </div>

            {/* Info panel — portal-rendered, anchored to right of picker */}
            <PopoverPrimitive.Portal>
                <PopoverPrimitive.Positioner align="start" anchor={pickerRef} className="isolate z-50" side="right" sideOffset={8}>
                    <PopoverPrimitive.Popup
                        className="bg-popover text-popover-foreground surface-edge data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=right]:slide-in-from-left-2 w-64 origin-(--transform-origin) overflow-hidden rounded-xl outline-hidden duration-100"
                        data-slot="popover-content"
                        onMouseEnter={cancelInfoClose}
                        onMouseLeave={scheduleInfoClose}
                    >
                        {infoModel ? <ModelDetailPanel displayName={getModelLabel(infoModel, nicknames)} model={infoModel} /> : null}
                    </PopoverPrimitive.Popup>
                </PopoverPrimitive.Positioner>
            </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
    );
};

export default ModelPicker;
