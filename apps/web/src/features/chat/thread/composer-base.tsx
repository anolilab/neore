"use client";

/**
 * ComposerBase - Shared visual component for composer
 *
 * Used by both the chat Composer and the landing page composer.
 * Provides the container structure with slots for customization.
 */

import cn from "@neore/ui/utils/cn";
import { clsx } from "clsx";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { useImperativeHandle, useRef } from "react";

export type ComposerMode = "text" | "image" | "video" | "audio";

export interface ComposerBaseRef {
    blur: () => void;
    focus: () => void;
}

export interface ComposerBaseProps {
    /** Plays the entrance (fade and slide in) when the composer mounts. Off for a composer that moves between split-view panes. */
    animateEntrance?: boolean;
    /** Content to render in the bottom toolbar */
    bottomToolbar?: ReactNode;
    /** The input area content (textarea, buttons, etc.) */
    children: ReactNode;
    className?: string;
    /** Compact mode - hides bottom toolbar for minimal appearance */
    compact?: boolean;
    /** Where the chat runs (its project), as chips under the panel; the slot is hidden while it holds nothing */
    context?: ReactNode;
    /** Data attribute for drag state */
    isDragging?: boolean;
    /** Current composer mode */
    mode: ComposerMode;
    /** Content to render in the mode settings row (above input) */
    modeSettings?: ReactNode;
    /** The output mode switch, at the top of the panel (a new chat only) */
    modeTabs?: ReactNode;
    /** Drag event handlers */
    onDragEnter?: (e: React.DragEvent) => void;
    onDragLeave?: (e: React.DragEvent) => void;
    onDragOver?: (e: React.DragEvent) => void;
    onDrop?: (e: React.DragEvent) => void;
    /** Chips at the top of the panel for what the composer is doing; it renders nothing when none apply */
    status?: ReactNode;
    /** Phone-sized touch targets (44px) in the toolbar: for a toolbar laid out for them (the thread composer), not one that is not. */
    touchToolbar?: boolean;
    /** View transition name for morph animations */
    viewTransitionName?: string;
}

/** A faint wash of the mode's colour from the top-left corner: the composer's cue for which mode it is in. */
const MODE_TINT = {
    audio: "from-rose-500/[0.03] dark:from-rose-400/[0.05]",
    image: "from-violet-500/[0.03] dark:from-violet-400/[0.05]",
    text: "from-foreground/[0.02] dark:from-foreground/[0.03]",
    video: "from-sky-500/[0.03] dark:from-sky-400/[0.05]",
} as const;

/**
 * Container component that provides the composer structure.
 */
const ComposerBase = ({
    animateEntrance = true,
    bottomToolbar,
    touchToolbar = false,
    children,
    className,
    compact = false,
    context,
    isDragging,
    mode,
    modeTabs,
    modeSettings,
    onDragEnter,
    onDragLeave,
    onDragOver,
    onDrop,
    ref,
    status,
    viewTransitionName,
}: ComposerBaseProps & { ref?: React.RefObject<ComposerBaseRef | null> }) => {
    const containerRef = useRef<HTMLDivElement>(null);

    useImperativeHandle(ref, () => {
        return {
            blur: () => {
                const input = containerRef.current?.querySelector(".tiptap") as HTMLElement | null;

                input?.blur();
            },
            focus: () => {
                const input = containerRef.current?.querySelector(".tiptap") as HTMLElement | null;

                input?.focus();
            },
        };
    }, []);

    const prefersReducedMotion = useReducedMotion();
    const skipEntrance = prefersReducedMotion || !animateEntrance;

    return (
        <motion.div
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className={cn("relative w-full", className)}
            data-dragging={isDragging}
            initial={skipEntrance ? false : { opacity: 0, scale: 0.98, y: 20 }}
            onDragEnter={onDragEnter}
            onDragLeave={onDragLeave}
            onDragOver={onDragOver}
            onDrop={onDrop}
            ref={containerRef}
            transition={{
                damping: 30,
                mass: 0.8,
                stiffness: 400,
                type: "spring",
            }}
        >
            {/* Main composer container: one raised panel, the input sits on it without a box of its own. */}
            <motion.div
                className={clsx(
                    "surface-flat w-full overflow-hidden rounded-[20px]",
                    "data-[dragging=true]:outline-ring data-[dragging=true]:bg-accent/50 data-[dragging=true]:-outline-offset-2 data-[dragging=true]:outline-2 data-[dragging=true]:outline-dashed",
                    "relative z-10",
                )}
                data-dragging={isDragging}
                data-mode={mode}
                data-view-transition={viewTransitionName}
            >
                <div aria-hidden="true" className={clsx("pointer-events-none absolute inset-0 bg-gradient-to-br to-transparent", MODE_TINT[mode])} />
                {/* Content wrapper, above the tint */}
                <div className="relative z-10">
                    {/* The mode switch starts where the settings strip below starts; a panel too narrow for it scrolls it sideways */}
                    {modeTabs && <div className="flex overflow-x-auto px-1.5 pt-1.5">{modeTabs}</div>}
                    {/* Status line: chips for what is going on; the wrapper hides itself while the line renders nothing */}
                    {status && <div className="px-3 pt-2.5 empty:hidden">{status}</div>}

                    {/* Mode settings row (image/video/audio options) */}
                    <AnimatePresence mode="popLayout">
                        {modeSettings && (
                            <motion.div
                                animate={{ height: "auto", opacity: 1 }}
                                className="flex flex-row items-center justify-between gap-2 overflow-hidden px-3 pt-2 pb-0"
                                exit={{ height: 0, opacity: 0 }}
                                initial={skipEntrance ? false : { height: 0, opacity: 0 }}
                                key="mode-settings"
                                transition={{ duration: 0.15, ease: "easeOut" }}
                            >
                                {modeSettings}
                            </motion.div>
                        )}
                    </AnimatePresence>

                    {/* Input row: attach, the text, voice and send. No box of its own, the panel is the surface */}
                    <div className="relative flex min-w-0 items-center justify-center px-3 pt-1.5">{children}</div>

                    {/* The settings strip, pressed into the panel; hidden in compact mode */}
                    <AnimatePresence>
                        {bottomToolbar && !compact && (
                            <motion.div
                                animate={{ height: "auto", opacity: 1 }}
                                className={cn(
                                    "@container/strip mx-2 mb-2 flex flex-row flex-wrap items-center gap-0.5 rounded-[12px] px-1 py-0.5",
                                    touchToolbar && "max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11",
                                )}
                                exit={{ height: 0, opacity: 0 }}
                                initial={skipEntrance ? false : { height: 0, opacity: 0 }}
                                transition={{ duration: 0.15, ease: "easeOut" }}
                            >
                                {bottomToolbar}
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>
            </motion.div>
            {/* Context row, under the panel: where the chat runs. The wrapper hides itself while the row renders nothing. */}
            {context && <div className="px-2 pt-2 empty:hidden">{context}</div>}
        </motion.div>
    );
};

ComposerBase.displayName = "ComposerBase";

export { ComposerBase };
