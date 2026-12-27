"use client";

/**
 * ThreadWelcomeSuggestions v2 - Welcome suggestions for empty threads
 *
 * No assistant-ui dependencies - uses Zustand store for composer text.
 */

import { useLingui } from "@lingui/react/macro";
import { Tabs, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import cn from "@neore/ui/utils/cn";
import { BookOpenIcon, CheckCircleIcon, FileTextIcon, LightbulbIcon, MagnifyingGlassIcon, VideoCameraIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { useOutsideClick } from "rooks";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";

/**
 * `opensBelow`: the chips sit under the composer in a centred layout, so the picked category's list opens below them over what follows
 * (an overlay, out of flow) instead of pushing the centred composer up.
 */
// The composer's breakpoint for placing them (`md:pointer-fine:`), in rem like the layout's classes.
const PLACEMENT_QUERY = "(min-width: 48rem) and (pointer: fine)";

interface ThreadWelcomeSuggestionsProps {
    className?: string;
    onOpenTabChange?: (tab: string) => void;
    opensBelow?: boolean;
    /** The open category, `""` for none. The composer passes it to both of its placements, so they always agree. */
    openTab?: string;
}

const ThreadWelcomeSuggestions: FC<ThreadWelcomeSuggestionsProps> = ({ className, onOpenTabChange, openTab, opensBelow = false }) => {
    const { t } = useLingui();
    const setComposerText = useChatUIStore((state) => state.setComposerText);
    const [ownTab, setOwnTab] = useState<string>("");
    const activeTab = openTab ?? ownTab;
    const setActiveTab = onOpenTabChange ?? setOwnTab;
    const isOpen = activeTab !== "";
    const listRef = useRef<HTMLDivElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const handleSuggestionClick = (prompt: string) => {
        setComposerText(prompt);
        // Picked, not typed (`draft-origin.ts`).
        markComposerDraft("suggestion");
        setActiveTab("");
    };

    const handleTabChange = (value: string) => {
        setActiveTab(activeTab === value ? "" : value);
    };

    const handleClickOutside = () => {
        // The placement the layout hides is outside every click, including one on the shown placement's own chips.
        if (!isOpen || containerRef.current?.getClientRects().length === 0) {
            return;
        }

        setActiveTab("");
    };

    // Close on click outside
    useOutsideClick(containerRef, handleClickOutside);

    // Crossing the placement breakpoint hides this placement and shows the other. Focus here moves to the same chip, or the same
    // suggestion, there, so it is not left on an element nobody can see. The list under the box opens over the page: shown now
    // with a category already open, it comes into view as it does when it opens.
    useEffect(() => {
        const media = globalThis.matchMedia?.(PLACEMENT_QUERY);
        const container = containerRef.current;

        if (!media || !container) {
            return undefined;
        }

        const followPlacement = () => {
            if (container.getClientRects().length > 0) {
                if (isOpen && opensBelow) {
                    listRef.current?.scrollIntoView({ block: "nearest" });
                }

                return;
            }

            const focused = document.activeElement;
            const shown = [...document.querySelectorAll<HTMLElement>("[data-welcome-suggestions]")].find(
                (other) => other !== container && other.getClientRects().length > 0,
            );

            if (!(focused instanceof HTMLElement) || !container.contains(focused) || !shown) {
                return;
            }

            // Both placements draw the same chips and, sharing the open category, the same suggestions, in the same order.
            const kind = focused.matches("[role='tab']") ? "[role='tab']" : "[data-welcome-suggestion]";
            const index = [...container.querySelectorAll<HTMLElement>(kind)].indexOf(focused);
            const target =
                shown.querySelectorAll<HTMLElement>(kind)[index] ??
                shown.querySelector<HTMLElement>("[role='tab'][aria-selected='true']") ??
                shown.querySelector<HTMLElement>("[role='tab']");

            target?.focus();
        };

        media.addEventListener("change", followPlacement);

        return () => media.removeEventListener("change", followPlacement);
    }, [isOpen, opensBelow]);

    const categories = {
        "fact-check": {
            icon: CheckCircleIcon,
            label: t`Fact Check`,
            suggestions: [
                t`Is it true that drinking 8 glasses of water daily is necessary?`,
                t`Verify the claim: "The Great Wall of China is visible from space"`,
                t`What's the scientific evidence for the health benefits of meditation?`,
                t`Fact check: Does sugar cause hyperactivity in children?`,
                t`Is the claim about 5G causing health issues supported by science?`,
            ],
        },
        ideas: {
            icon: LightbulbIcon,
            label: t`Ideas`,
            suggestions: [
                t`Brainstorm creative marketing strategies for a new product`,
                t`Generate unique business ideas for 2025`,
                t`Suggest innovative solutions to reduce plastic waste`,
                t`What are some creative date night ideas?`,
                t`Brainstorm ways to improve team productivity`,
            ],
        },
        research: {
            icon: BookOpenIcon,
            label: t`Research`,
            suggestions: [
                t`What are the latest developments in quantum computing?`,
                t`Explain the causes and effects of climate change`,
                t`Compare the pros and cons of renewable energy sources`,
                t`What are the key findings from recent AI research papers?`,
                t`Summarize the history of the internet`,
            ],
        },
        search: {
            icon: MagnifyingGlassIcon,
            label: t`Search`,
            suggestions: [
                t`Find the best restaurants near me for Italian cuisine`,
                t`What are the top-rated productivity apps in 2025?`,
                t`Search for the latest news about space exploration`,
                t`Find tutorials on how to learn Python programming`,
                t`What are the current trends in web development?`,
            ],
        },
        videos: {
            icon: VideoCameraIcon,
            label: t`Videos`,
            suggestions: [
                t`Create a script for a 5-minute educational video about photosynthesis`,
                t`Suggest video ideas for a tech YouTube channel`,
                t`Write a video description for a product launch`,
                t`What are the best practices for video editing?`,
                t`Generate a storyboard for a short documentary`,
            ],
        },
        writing: {
            icon: FileTextIcon,
            label: t`Writing`,
            suggestions: [
                t`Help me write a professional email to my manager`,
                t`Create an outline for a blog post about sustainable living`,
                t`Write a compelling product description for an e-commerce site`,
                t`Draft a cover letter for a software engineering position`,
                t`Generate ideas for a creative writing story`,
            ],
        },
    };

    const buildSuggestionHandlers = () => {
        const handlers: Record<string, () => void> = {};

        for (const [categoryKey, category] of Object.entries(categories)) {
            for (const suggestion of category.suggestions) {
                const key = `${categoryKey}-${suggestion}`;

                handlers[key] = () => {
                    handleSuggestionClick(suggestion);
                };
            }
        }

        return handlers;
    };

    const suggestionHandlers = buildSuggestionHandlers();

    // Below the centred composer the list opens over the page: on a short window it would run past the bottom, so it scrolls into
    // view as it opens (and as another tab replaces it).
    useEffect(() => {
        if (isOpen && opensBelow) {
            listRef.current?.scrollIntoView({ block: "nearest" });
        }
    }, [activeTab, isOpen, opensBelow]);

    const suggestionList = isOpen && activeTab !== "" && (
        <div className={cn("surface-raised max-h-56 overflow-y-auto rounded-xl p-1", opensBelow && "absolute inset-x-0 top-full z-20")} ref={listRef}>
            {Object.entries(categories).map(([key, category]) => {
                if (key !== activeTab) {
                    return undefined;
                }

                const Icon = category.icon;

                return (
                    <div className="flex flex-col" key={key}>
                        {category.suggestions.map((suggestion) => {
                            const suggestionKey = `${key}-${suggestion}`;

                            return (
                                <button
                                    className={cn(
                                        "group relative flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors outline-none",
                                        "focus-visible:ring-ring focus-visible:ring-2",
                                        "hover:bg-surface-row-hover focus-visible:bg-surface-row-hover active:bg-surface-row-active",
                                    )}
                                    data-welcome-suggestion=""
                                    key={suggestionKey}
                                    onClick={suggestionHandlers[suggestionKey]}
                                    type="button"
                                >
                                    <Icon className="text-muted-foreground group-hover:text-foreground dark:text-muted-foreground dark:group-hover:text-foreground size-4 shrink-0 transition-colors" />
                                    <span className="text-foreground flex-1 leading-relaxed">{suggestion}</span>
                                </button>
                            );
                        })}
                    </div>
                );
            })}
        </div>
    );

    return (
        <div className={cn("flex w-full flex-col", opensBelow && "relative", className)} data-welcome-suggestions="" ref={containerRef}>
            <Tabs className="flex flex-col gap-2" onValueChange={handleTabChange} value={activeTab}>
                {!opensBelow && suggestionList}
                <TabsList
                    className="h-auto w-full flex-wrap justify-center gap-1.5 bg-transparent p-0 group-data-horizontal/tabs:h-auto dark:bg-transparent"
                    variant="line"
                >
                    {Object.entries(categories).map(([key, category]) => {
                        const Icon = category.icon;

                        return (
                            <TabsTrigger
                                className="surface-hairline hover:bg-surface-row-hover data-active:bg-surface-row-active! text-muted-foreground hover:text-foreground data-active:text-foreground h-7 flex-none rounded-full px-2.5 text-xs font-normal after:hidden"
                                key={key}
                                value={key}
                            >
                                <Icon className="size-3.5" />
                                {category.label}
                            </TabsTrigger>
                        );
                    })}
                </TabsList>
                {/* Below the chips it also follows them in the page, so Tab from a category reaches its choices next. */}
                {opensBelow && suggestionList}
            </Tabs>
        </div>
    );
};

export default ThreadWelcomeSuggestions;
