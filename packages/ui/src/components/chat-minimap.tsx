"use client";

import { Button } from "@ui/components/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@ui/components/hover-card";
import cn from "@ui/utils/cn";
import type { ComponentProps, ReactNode } from "react";
import { createContext, use, useId } from "react";

export type ChatMinimapSide = "left" | "right";

interface ChatMinimapPayload {
    description?: ReactNode;
    title: ReactNode;
}

export interface ChatMinimapProps extends ComponentProps<"nav"> {
    /** Which side of the rail the preview card opens on. The ticks line up against the opposite edge. */
    side?: ChatMinimapSide;
}

export interface ChatMinimapItemProps extends Omit<ComponentProps<typeof Button>, "title"> {
    /** Marks the turn being read: its tick is drawn in full strength and is announced as the current location. */
    active?: boolean;
    /** The line under the title in the preview card. */
    description?: ReactNode;
    /** The preview card's heading. */
    title: ReactNode;
}

const HOVER_OPEN_DELAY_MS = 80;
const HOVER_CLOSE_DELAY_MS = 100;

/**
 * The tick under the pointer (or keyboard focus) grows, and its neighbours grow and brighten less the further they are,
 * like a dock. It reads the item's siblings, so the items have to be direct children of the rail.
 * A tick that is itself hovered or focused is left out of the neighbour rules, and a tick one step from the pointer is
 * left out of the two-step rules, so the closer input always wins when hover and keyboard focus are on different ticks.
 */
const ITEM_FALLOFF_CLASS_NAME = [
    "[&:is(:hover,:focus-visible)_svg]:w-6",
    "[&:not(:is(:hover,:focus-visible)):has(+[data-minimap-item]:is(:hover,:focus-visible))_svg]:w-5",
    "[[data-minimap-item]:is(:hover,:focus-visible)+&:not(:is(:hover,:focus-visible))_svg]:w-5",
    "[&:not(:is(:hover,:focus-visible)):not(:has(+[data-minimap-item]:is(:hover,:focus-visible))):not(:is([data-minimap-item]:is(:hover,:focus-visible)+*)):has(+*+[data-minimap-item]:is(:hover,:focus-visible))_svg]:w-4",
    "[[data-minimap-item]:is(:hover,:focus-visible)+*+&:not(:is(:hover,:focus-visible)):not(:has(+[data-minimap-item]:is(:hover,:focus-visible))):not(:is([data-minimap-item]:is(:hover,:focus-visible)+*))_svg]:w-4",
    "focus-visible:text-foreground",
    "[&:not(:is(:hover,:focus-visible)):has(+[data-minimap-item]:is(:hover,:focus-visible))]:text-foreground/90",
    "[[data-minimap-item]:is(:hover,:focus-visible)+&:not(:is(:hover,:focus-visible))]:text-foreground/90",
    "[&:not(:is(:hover,:focus-visible)):not(:has(+[data-minimap-item]:is(:hover,:focus-visible))):not(:is([data-minimap-item]:is(:hover,:focus-visible)+*)):has(+*+[data-minimap-item]:is(:hover,:focus-visible))]:text-foreground/75",
    "[[data-minimap-item]:is(:hover,:focus-visible)+*+&:not(:is(:hover,:focus-visible)):not(:has(+[data-minimap-item]:is(:hover,:focus-visible))):not(:is([data-minimap-item]:is(:hover,:focus-visible)+*))]:text-foreground/75",
].join(" ");

const ChatMinimapContext = createContext<ChatMinimapSide>("right");

const isChatMinimapPayload = (value: unknown): value is ChatMinimapPayload => typeof value === "object" && value !== null && "title" in value;

/**
 * A rail of short lines that maps a conversation: one `ChatMinimapItem` per turn. Hovering or focusing a line opens a
 * card that previews the turn. Give the rail its accessible name with `aria-label`, and each item its own.
 */
export const ChatMinimap = ({ children, className, side = "right", ...props }: ChatMinimapProps) => (
    <ChatMinimapContext value={side}>
        <HoverCard>
            {({ payload }) => (
                <>
                    <nav
                        className={cn(
                            "group/chat-minimap flex w-fit flex-col overflow-y-auto px-1 py-1 [scrollbar-gutter:stable]",
                            side === "left" ? "items-end rtl:items-start" : "items-start rtl:items-end",
                            className,
                        )}
                        data-side={side}
                        data-slot="chat-minimap"
                        {...props}
                    >
                        {children}
                    </nav>
                    <HoverCardContent align="center" className="w-64" side={side} sideOffset={8}>
                        {isChatMinimapPayload(payload) ? (
                            <div className="flex flex-col gap-0.5" data-slot="chat-minimap-card">
                                <p className="text-popover-foreground line-clamp-2 text-sm font-medium break-words">{payload.title}</p>
                                {payload.description ? (
                                    <p className="text-muted-foreground line-clamp-2 text-xs leading-relaxed">{payload.description}</p>
                                ) : null}
                            </div>
                        ) : null}
                    </HoverCardContent>
                </>
            )}
        </HoverCard>
    </ChatMinimapContext>
);

export const ChatMinimapItem = ({ active = false, className, description, title, ...props }: ChatMinimapItemProps) => {
    const side = use(ChatMinimapContext);
    const descriptionId = useId();
    const payload: ChatMinimapPayload = { description, title };

    return (
        <HoverCardTrigger
            closeDelay={HOVER_CLOSE_DELAY_MS}
            delay={HOVER_OPEN_DELAY_MS}
            payload={payload}
            render={
                <Button
                    aria-current={active ? "location" : undefined}
                    aria-describedby={description ? descriptionId : undefined}
                    className={cn(
                        "text-muted-foreground/80 hover:text-foreground data-active:text-foreground! data-popup-open:text-foreground h-6 w-8 rounded-none px-1 transition-colors forced-colors:data-active:[&_svg]:h-1 any-pointer-coarse:h-11 any-pointer-coarse:w-11 hover:bg-transparent dark:hover:bg-transparent",
                        ITEM_FALLOFF_CLASS_NAME,
                        side === "left" ? "justify-end rtl:justify-start" : "justify-start rtl:justify-end",
                        className,
                    )}
                    data-active={active || undefined}
                    data-minimap-item=""
                    size="icon-xs"
                    variant="ghost"
                    {...props}
                />
            }
        >
            <svg
                aria-hidden="true"
                className={cn(
                    "size-auto h-0.5 w-3 overflow-visible transition-[width] duration-200 ease-out motion-reduce:transition-none",
                    side === "left" && "-scale-x-100",
                )}
                preserveAspectRatio="none"
                viewBox="0 0 24 2"
            >
                <rect fill="currentColor" height="2" width="24" />
            </svg>
            {description ? (
                <span className="sr-only" id={descriptionId}>
                    {description}
                </span>
            ) : null}
        </HoverCardTrigger>
    );
};
