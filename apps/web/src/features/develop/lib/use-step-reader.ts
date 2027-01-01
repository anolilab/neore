import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { holdPlace } from "./hold-place";

/** Steps whose code is drawn before the reader has scrolled anywhere. */
const FIRST_MOUNTED = 2;

/** The set with `more` in it; the same set when they all are. */
const withAll = (known: ReadonlySet<number>, more: ReadonlyArray<number>): ReadonlySet<number> =>
    more.every((index) => known.has(index)) ? known : new Set([...known, ...more]);

/**
 * Which step of a long reading is current, and which draw their code. Scrolling moves the current step (the step that stands in a band near the
 * top of the window); only the steps near the window draw their diffs, and keep them once drawn, so a comment typed in one is not lost by
 * scrolling on. `start` is where the reading begins, a step counted from 0: it is used once, when the reader opens. The page is scrolled there,
 * and the step's heading takes the focus only when `focusStart` is set (the reader was sent there), never as a side effect of opening the tab.
 */
export const useStepReader = ({ count, focusStart, start }: { count: number; focusStart: boolean; start: number }) => {
    const [current, setCurrent] = useState(start);
    const [mounted, setMounted] = useState<ReadonlySet<number>>(
        () => new Set([...Array.from({ length: FIRST_MOUNTED }, (_, index) => index), start, start + 1]),
    );
    const sections = useRef<Map<number, HTMLElement>>(new Map());
    const headings = useRef<Map<number, HTMLElement>>(new Map());
    const pinnedUntil = useRef(0);
    const hasObserver = typeof IntersectionObserver !== "undefined";

    const goTo = useCallback((index: number) => {
        const last = sections.current.size - 1;
        const target = Math.max(0, Math.min(index, last));

        pinnedUntil.current = Date.now() + 800;
        flushSync(() => {
            setCurrent(target);
            setMounted((known) => new Set([...known, target, target + 1]));
        });
        sections.current.get(target)?.scrollIntoView?.({ block: "start" });
        headings.current.get(target)?.focus({ preventScroll: true });
    }, []);

    // The reading begins at its start step: scrolled to, and focused only when the reader was sent there.
    useEffect(() => {
        if (start === 0 && !focusStart) {
            return;
        }

        pinnedUntil.current = Date.now() + 800;
        sections.current.get(start)?.scrollIntoView?.({ block: "start" });

        if (focusStart) {
            headings.current.get(start)?.focus({ preventScroll: true });
        }
        // Once, when the reader opens: a later change of the marks must not move the reader.
    }, []);

    useEffect(() => {
        if (!hasObserver) {
            return undefined;
        }

        const inBand = new Set<number>();
        const observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    const index = Number((entry.target as HTMLElement).dataset.stepIndex);

                    if (entry.isIntersecting) {
                        inBand.add(index);
                    } else {
                        inBand.delete(index);
                    }
                }

                if (Date.now() < pinnedUntil.current || inBand.size === 0) {
                    return;
                }

                setCurrent(Math.max(...inBand));
            },
            { rootMargin: "-15% 0px -75% 0px" },
        );

        for (const section of sections.current.values()) {
            observer.observe(section);
        }

        return () => observer.disconnect();
    }, [hasObserver, count]);

    const mountNear = useEffectEvent((near: number[]): void => {
        const anchor = headings.current.get(current);
        const restore = anchor !== undefined && near.some((index) => index < current) ? holdPlace(anchor) : undefined;

        flushSync(() => setMounted((known) => withAll(known, near)));
        restore?.();
    });

    useEffect(() => {
        if (!hasObserver) {
            return undefined;
        }

        const observer = new IntersectionObserver(
            (entries) => {
                const near = entries.filter((entry) => entry.isIntersecting).map((entry) => Number((entry.target as HTMLElement).dataset.stepIndex));

                if (near.length === 0) {
                    return;
                }

                mountNear(near);
            },
            { rootMargin: "100% 0px" },
        );

        for (const section of sections.current.values()) {
            observer.observe(section);
        }

        return () => observer.disconnect();
    }, [hasObserver, count]);

    const keep = (map: { current: Map<number, HTMLElement> }, index: number) => (element: HTMLElement | null) => {
        if (element === null) {
            map.current.delete(index);
        } else {
            map.current.set(index, element);
        }
    };

    return {
        current,
        goTo,
        headingRef: (index: number) => keep(headings, index),
        isMounted: (index: number): boolean => !hasObserver || mounted.has(index),
        sectionRef: (index: number) => keep(sections, index),
    };
};
