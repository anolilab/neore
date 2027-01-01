"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { ChatCircleIcon, CheckIcon, CodeIcon, CurrencyBtcIcon, GlobeIcon, GraduationCapIcon, MusicNoteIcon, TrendUpIcon } from "@phosphor-icons/react";
import { clsx } from "clsx";
import type { ComponentType, FC } from "react";

import { Github, Twitter, Youtube } from "@/components/brand-icons";
import type { ResearchDepth, SearchMode } from "@/features/chat/core/stores/model-store";

import { COMPOSER_STRIP_ON } from "./composer-strip-select";
import { DEPTH_ORDER, useResearchDepthDescriptions, useResearchDepthLabels } from "./research-depth";

/**
 * Lucide icons and the local brand SVGs (plain function components, since lucide v1
 * dropped brand icons) have different component types; only the props actually used
 * here are part of the contract.
 */
type SearchModeIcon = ComponentType<{ className?: string; size?: number | string }>;

interface SearchModeInfo {
    description: string;
    enabled: boolean;
    icon: SearchModeIcon;
    id: SearchMode;
    label: string;
}

interface ComposerSearchModeProps {
    /** How far a search goes. Leave out with `onDepthChange` where only the mode can be picked. */
    depth?: ResearchDepth;
    /** The id of a note that says why the control is disabled, so a screen reader reads it with the control. */
    describedBy?: string;
    disabled?: boolean;
    mode: SearchMode;
    onDepthChange?: (depth: ResearchDepth) => void;
    onModeChange: (mode: SearchMode) => void;
}

/** The search modes with their labels. */
const useSearchModes = (): SearchModeInfo[] => {
    const { t } = useLingui();
    /*
     * This used to gate every mode but "chat" behind
     * `user.plan === "premium"`. The session user has no `plan` field and this
     * app has no plan tier at all — billing is credit-based — so the check was
     * always false: every user, paying or not, saw twelve working search modes
     * locked behind an upsell for a subscription that is not sold. Removed
     * rather than left as a paywall that can never open. Re-add it here if a
     * real entitlement source ever lands.
     */

    const modes: SearchModeInfo[] = [
        { description: t`Talk to the model directly`, enabled: true, icon: ChatCircleIcon, id: "chat", label: t`No search` },
        { description: t`Search across the entire internet`, enabled: true, icon: GlobeIcon, id: "web", label: t`Web` },
        { description: t`Search academic papers and PDFs`, enabled: true, icon: GraduationCapIcon, id: "academic", label: t`Academic` },
        { description: t`Search X posts`, enabled: true, icon: Twitter, id: "x", label: t`X` },
        { description: t`Search Reddit posts`, enabled: true, icon: ChatCircleIcon, id: "reddit", label: t`Reddit` },
        { description: t`Search YouTube videos and channels`, enabled: true, icon: Youtube, id: "youtube", label: t`YouTube` },
        { description: t`Stock and currency information`, enabled: true, icon: TrendUpIcon, id: "stocks", label: t`Stocks` },
        { description: t`Cryptocurrency research`, enabled: true, icon: CurrencyBtcIcon, id: "crypto", label: t`Crypto` },
        { description: t`Search Stack Overflow for programming help`, enabled: true, icon: CodeIcon, id: "code", label: t`Code` },
        { description: t`Search GitHub repositories and code`, enabled: true, icon: Github, id: "github", label: t`GitHub` },
        { description: t`Search songs, artists, and albums`, enabled: true, icon: MusicNoteIcon, id: "spotify", label: t`Spotify` },
    ];

    return modes;
};

const ComposerSearchMode: FC<ComposerSearchModeProps> = ({ depth, describedBy, disabled, mode, onDepthChange, onModeChange }) => {
    const { t } = useLingui();
    const modes = useSearchModes();
    const enabledModes = modes.filter((m) => m.enabled);
    // modes is a non-empty array, so modes[0] is always defined
    const currentMode = (modes.find((m) => m.id === mode) ?? modes[0]) as SearchModeInfo;
    const isSearching = mode !== "chat";
    // Off, the control names what it does, not the state "chat".
    const CurrentIcon = isSearching ? currentMode.icon : GlobeIcon;
    const depthLabels = useResearchDepthLabels();
    const depthDescriptions = useResearchDepthDescriptions();
    // The standard depth goes without saying.
    const currentLabel = depth === undefined || depth === "balanced" ? currentMode.label : `${currentMode.label} · ${depthLabels[depth]}`;

    return (
        <DropdownMenu>
            <Tooltip>
                <TooltipTrigger
                    render={
                        <DropdownMenuTrigger
                            aria-describedby={describedBy}
                            disabled={disabled}
                            render={
                                <Button
                                    className={clsx(
                                        "bg-transparent hover:bg-surface-row-hover dark:hover:bg-surface-row-hover rounded-lg text-muted-foreground hover:text-foreground h-7 gap-1 px-2",
                                        isSearching && COMPOSER_STRIP_ON,
                                    )}
                                    variant="ghost"
                                >
                                    <CurrentIcon className="size-3 shrink-0" />
                                    <span className={clsx(!isSearching && "@max-[40rem]/strip:sr-only")}>{isSearching ? currentLabel : t`Search`}</span>
                                </Button>
                            }
                        />
                    }
                />
                <TooltipContent side="top" sideOffset={8}>
                    <p>{t`Search mode: ${currentLabel}`}</p>
                </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className="max-h-[400px] min-w-[240px] overflow-y-auto" sideOffset={6}>
                {/* First, so it is not below the long list of places to search; it waits for one to be picked. */}
                {depth !== undefined && onDepthChange && (
                    <>
                        <div className="text-muted-foreground px-2 py-1.5 text-xs font-semibold">{t`Search depth`}</div>
                        {DEPTH_ORDER.map((option) => (
                            <DropdownMenuItem
                                aria-checked={depth === option}
                                className="flex flex-row gap-2.5"
                                disabled={!isSearching}
                                key={option}
                                onClick={() => onDepthChange(option)}
                                role="menuitemradio"
                            >
                                <span className="font-medium">{depthLabels[option]}</span>
                                <span className="text-muted-foreground grow truncate text-xs">{depthDescriptions[option]}</span>
                                {depth === option && <CheckIcon aria-hidden="true" className="text-primary-text size-4 shrink-0" />}
                            </DropdownMenuItem>
                        ))}
                        <DropdownMenuSeparator />
                    </>
                )}
                <div className="text-muted-foreground px-2 py-1.5 text-xs font-semibold">{t`Choose search mode`}</div>
                {enabledModes.map(({ description, icon: Icon, id, label }) => (
                    <DropdownMenuItem
                        aria-checked={mode === id}
                        className="flex flex-row gap-2.5 py-2.5"
                        key={id}
                        onClick={() => onModeChange(id)}
                        role="menuitemradio"
                    >
                        <Icon className="mt-0.5 size-5 shrink-0" />
                        <div className="flex grow flex-col items-start gap-0.5">
                            <span className="font-medium">{label}</span>
                            <span className="text-muted-foreground text-xs">{description}</span>
                        </div>
                        {mode === id && <CheckIcon aria-hidden="true" className="text-primary-text size-4 shrink-0" />}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default ComposerSearchMode;
