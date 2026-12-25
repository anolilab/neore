"use client";

/**
 * ComposerBase - Shared visual component for composer
 *
 * A tray with a card on it. The card (drawn by `ComposerInputArea`) holds what the person says; the tray holds how it is done:
 * what matters now on its top edge (the mode switch, what is running, a request), the model and the settings on its bottom edge.
 */

import cn from "@neore/ui/utils/cn";
import { clsx } from "clsx";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { useImperativeHandle, useRef } from "react";

import { FoldAway } from "./composer-fold";
import { COMPOSER_STRIP, COMPOSER_TRAY } from "./composer-tray";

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
            {/* The tray. The compact composer has no edges to hold anything, so it stays one flat box. */}
            <motion.div
                className={clsx(
                    "w-full overflow-hidden",
                    compact ? "surface-flat rounded-[20px]" : COMPOSER_TRAY,
                    "data-[dragging=true]:outline-ring data-[dragging=true]:bg-accent/50 data-[dragging=true]:-outline-offset-2 data-[dragging=true]:outline-2 data-[dragging=true]:outline-dashed",
                    "relative z-10",
                )}
                data-dragging={isDragging}
                data-mode={mode}
                data-view-transition={viewTransitionName}
            >
                {/* A tray too narrow for the mode switch scrolls it sideways */}
                {modeTabs && <div className="flex overflow-x-auto px-0.5 pt-0.5 pb-2">{modeTabs}</div>}
                {/* Status line: chips for what is going on; the wrapper hides itself while the line renders nothing */}
                {status && <div className="px-2 pt-1 pb-2 empty:hidden">{status}</div>}

                <div className={cn("relative min-w-0", compact && "flex items-center justify-center px-3 pt-1.5")}>{children}</div>

                {/* The tray's bottom edge; hidden in compact mode */}
                <FoldAway>
                    <AnimatePresence>
                        {bottomToolbar && !compact && (
                            <motion.div
                                animate={{ height: "auto", opacity: 1 }}
                                className={cn(COMPOSER_STRIP, touchToolbar && "max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11")}
                                exit={{ height: 0, opacity: 0 }}
                                initial={skipEntrance ? false : { height: 0, opacity: 0 }}
                                transition={{ duration: 0.15, ease: "easeOut" }}
                            >
                                {bottomToolbar}
                            </motion.div>
                        )}
                    </AnimatePresence>
                </FoldAway>
            </motion.div>
            {/* Context row, under the panel: where the chat runs. The wrapper hides itself while the row renders nothing. */}
            {context && (
                <FoldAway>
                    <div className="px-2 pt-2 empty:hidden">{context}</div>
                </FoldAway>
            )}
        </motion.div>
    );
};

ComposerBase.displayName = "ComposerBase";

export { ComposerBase };
