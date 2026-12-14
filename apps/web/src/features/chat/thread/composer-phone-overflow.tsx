"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import cn from "@neore/ui/utils/cn";
import { Ellipsis } from "lucide-react";
import type { FC, ReactNode } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import useModelInfo from "@/features/chat/core/hooks/use-model-info";
import useThreadUsage from "@/features/chat/core/hooks/use-thread-usage";

/**
 * The composer toolbar's rarely used controls (a side question, the context meter, the response language) behind one button on a
 * phone, where the row has room for the model, the mode and the goal at touch size. They are components with their own popovers, so
 * the popover stays mounted while closed, as the header's overflow does (`MobileHeaderActions`).
 */
const ComposerPhoneOverflow: FC<{ children: ReactNode }> = ({ children }) => {
    const { t } = useLingui();
    const { threadId } = useChatThread();
    const usage = useThreadUsage(threadId);
    const { contextWindow } = useModelInfo(threadId);
    // The context meter's own thresholds (amber from 70%, red from 90%), read the same way: the ring sits inside the closed popup on a phone, so the
    // button carries the warning.
    const contextShare = contextWindow ? (usage?.totalTokens ?? 0) / contextWindow : 0;
    const isContextHigh = contextShare >= 0.7;
    const isContextCritical = contextShare >= 0.9;
    const isContextFull = contextShare >= 1;
    let label = t`Composer options`;

    if (isContextFull) {
        label = t`Composer options, the context is full`;
    } else if (isContextCritical) {
        label = t`Composer options, the context is nearly full`;
    } else if (isContextHigh) {
        label = t`Composer options, the context is filling up`;
    }

    return (
        <Popover>
            <PopoverTrigger
                aria-label={label}
                className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring relative flex size-11 shrink-0 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:outline-hidden"
                type="button"
            >
                <Ellipsis aria-hidden="true" className={cn("size-5", isContextCritical && "text-destructive")} />
                {/* In forced-colors mode the dot is drawn in the system text colour, so the warning stays visible when the amber and red are replaced. */}
                {isContextHigh && (
                    <span
                        aria-hidden="true"
                        className={cn(
                            "absolute top-2 right-2 size-2 rounded-full forced-colors:bg-[CanvasText]",
                            isContextCritical ? "bg-destructive" : "bg-warning-foreground",
                        )}
                    />
                )}
            </PopoverTrigger>
            <PopoverContent
                align="end"
                aria-label={t`Composer options`}
                className="max-h-(--available-height) w-auto max-w-[calc(100vw-1rem)] flex-row flex-wrap items-center gap-1 overflow-y-auto p-1.5 [&_button]:min-h-11 [&_button]:min-w-11"
                keepMounted
                side="top"
            >
                {children}
            </PopoverContent>
        </Popover>
    );
};

export default ComposerPhoneOverflow;
