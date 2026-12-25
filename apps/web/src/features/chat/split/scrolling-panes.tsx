"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import PaneOverview from "./pane-overview";
import type { SplitAction, SplitLayout } from "./split-layout";
import { activeThreadIdOf, clampPaneWidth, DEFAULT_PANE_PX, MAX_PANE_PX, MIN_PANE_PX } from "./split-layout";
import type { TabInfo } from "./tab-info";

/** How far one press of an arrow key moves a pane's edge. */
const WIDTH_STEP_PX = 40;

interface ScrollingPaneProps {
    children: ReactNode;
    /** The only pane: it takes the whole strip, so it has no width to change. */
    isAlone: boolean;
    onWidth: (width: number) => void;
    position: number;
    width: number;
}

/**
 * One pane at its own width, with the edge that changes it. No other pane changes its width when this one does. The last one also takes the
 * room that is left in the strip, so there is no gap beside it.
 */
const ScrollingPane: FC<ScrollingPaneProps> = ({ children, isAlone, onWidth, position, width }) => {
    const { t } = useLingui();
    const paneRef = useRef<HTMLDivElement>(null);
    // The width while the edge is dragged: it is saved once, when the drag ends.
    const [dragged, setDragged] = useState<number | undefined>(undefined);
    // `to` is the width the pointer is at now, read when the drag ends: the render that shows it may not have come yet.
    const drag = useRef<{ from: number; isRtl: boolean; to?: number; width: number } | undefined>(undefined);
    const shown = dragged ?? width;

    const startDrag = (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || !paneRef.current) {
            return;
        }

        event.currentTarget.setPointerCapture(event.pointerId);
        // From what is on screen, not what is saved: a pane is never drawn wider than the window.
        drag.current = { from: event.clientX, isRtl: getComputedStyle(event.currentTarget).direction === "rtl", width: paneRef.current.offsetWidth };
    };
    const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
        if (!drag.current) {
            return;
        }

        const moved = event.clientX - drag.current.from;

        drag.current.to = clampPaneWidth(drag.current.width + (drag.current.isRtl ? -moved : moved));
        setDragged(drag.current.to);
    };
    const endDrag = () => {
        const to = drag.current?.to;

        if (to !== undefined) {
            onWidth(to);
        }

        drag.current = undefined;
        setDragged(undefined);
    };
    const cancelDrag = () => {
        drag.current = undefined;
        setDragged(undefined);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape" && drag.current) {
            event.preventDefault();
            cancelDrag();

            return;
        }

        const isRtl = getComputedStyle(event.currentTarget).direction === "rtl";
        const step = isRtl ? -WIDTH_STEP_PX : WIDTH_STEP_PX;
        // A pane wider than the window is drawn at the window's width: the keys start from what is seen.
        const from = Math.min(width, paneRef.current?.offsetWidth || width);
        const next = { ArrowLeft: from - step, ArrowRight: from + step, End: MAX_PANE_PX, Home: MIN_PANE_PX }[event.key];

        if (next === undefined || event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }

        event.preventDefault();
        onWidth(next);
    };

    return (
        <div
            className="border-border relative h-full max-w-full shrink-0 border-e last:grow last:border-e-0"
            data-scrolling-pane=""
            ref={paneRef}
            style={{ width: shown }}
        >
            {children}
            {!isAlone && (
                <div
                    aria-label={t`Width of pane ${position}`}
                    aria-valuemax={MAX_PANE_PX}
                    aria-valuemin={MIN_PANE_PX}
                    aria-valuenow={shown}
                    aria-valuetext={t`${shown} pixels`}
                    className="hover:bg-ring/50 focus-visible:bg-ring absolute inset-y-0 end-0 z-10 w-2 cursor-col-resize touch-none outline-none pointer-coarse:w-4"
                    onDoubleClick={() => onWidth(DEFAULT_PANE_PX)}
                    onKeyDown={onKeyDown}
                    onLostPointerCapture={endDrag}
                    onPointerCancel={cancelDrag}
                    onPointerDown={startDrag}
                    onPointerMove={moveDrag}
                    role="slider"
                    tabIndex={0}
                />
            )}
        </div>
    );
};

interface ScrollingPanesProps {
    dispatch: (action: SplitAction) => void;
    info: Readonly<Record<string, TabInfo>>;
    layout: SplitLayout;
    renderPane: (threadId: string, index: number) => ReactNode;
}

/**
 * The split view with "Scrolling panes" on: panes keep the width they were given and the strip scrolls sideways, so a pane that is added
 * or resized never squeezes the others. The focused pane is brought into view, and the overview names the ones that are not.
 */
const ScrollingPanes: FC<ScrollingPanesProps> = ({ dispatch, info, layout, renderPane }) => {
    const stripRef = useRef<HTMLDivElement>(null);
    const count = layout.panes.length;
    const hasShown = useRef(false);

    useEffect(() => {
        const pane = stripRef.current?.querySelectorAll<HTMLElement>("[data-scrolling-pane]")[layout.focus];
        // The first time there is nothing to follow: the strip starts where the focused pane is.
        const isSmooth = hasShown.current && !globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;

        hasShown.current = true;
        pane?.scrollIntoView({ behavior: isSmooth ? "smooth" : "instant", block: "nearest", inline: "nearest" });
    }, [count, layout.focus]);

    return (
        <div className="flex h-full min-h-0 flex-col">
            {count > 1 && <PaneOverview info={info} layout={layout} onPick={(index) => dispatch({ index, type: "focus" })} />}
            <div className="flex min-h-0 flex-1 overflow-x-auto overscroll-x-contain" data-pane-scroller="" ref={stripRef}>
                {layout.panes.map((pane, index) => {
                    const threadId = activeThreadIdOf(pane);

                    return (
                        <ScrollingPane
                            isAlone={count === 1}
                            key={threadId}
                            onWidth={(width) => dispatch({ index, type: "setWidth", width })}
                            position={index + 1}
                            width={pane.width ?? DEFAULT_PANE_PX}
                        >
                            {renderPane(threadId, index)}
                        </ScrollingPane>
                    );
                })}
            </div>
        </div>
    );
};

export default ScrollingPanes;
