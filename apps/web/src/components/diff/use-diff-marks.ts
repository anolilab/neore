import type { DiffMatch } from "@neore/client-runtime";
import { useEffect, useMemo, useRef } from "react";

import { clearHighlights, DIFF_HIGHLIGHTS, installHighlightStyles, setHighlights } from "@/features/chat/thread/find/highlight";

/** The line a match is in: of the patch by its position, or one shown around a change by its number. */
const lineOf = ({ at, line }: Pick<DiffMatch, "at" | "line">): string => (at === null ? `file:${String(line)}` : String(at));

/** The row a match is in, when its file is open and the line is drawn. */
export const rowOfMatch = (container: HTMLElement, { at, key, line }: DiffMatch): HTMLElement | null => {
    const file = [...container.querySelectorAll<HTMLElement>("[data-review-file]")].find((element) => element.dataset.fileKey === key);

    return file?.querySelector<HTMLElement>(at === null ? `[data-file-line="${String(line)}"]` : `[data-line-row="${String(at)}"]`) ?? null;
};

/** The match in the drawn text of its line, which starts with the line's sign. Colours and changed words have that text in pieces. */
const rangeOfMatch = (row: Element, { end, start }: DiffMatch): Range | undefined => {
    const content = row.querySelector("[data-line-text]") ?? row;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let passed = 0;
    let hasStart = false;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const { length } = node.textContent ?? "";

        if (!hasStart && start + 1 < passed + length) {
            range.setStart(node, start + 1 - passed);
            hasStart = true;
        }

        if (hasStart && end + 1 <= passed + length) {
            range.setEnd(node, end + 1 - passed);

            return range;
        }

        passed += length;
    }

    return undefined;
};

/** Whether the line is drawn in a part that is closed: there is nothing to scroll to until it opens. */
const isInClosedPart = (range: Range): boolean => range.startContainer.parentElement?.closest("[hidden]") != null;

/** Brings a match to the middle of the screen, and into view in a line that is scrolled sideways. */
const showRange = (range: Range): void => {
    const line = range.startContainer.parentElement;

    line?.scrollIntoView({ block: "center", inline: "nearest" });

    for (let box = line; box; box = box.parentElement) {
        if (box.scrollWidth > box.clientWidth && ["auto", "scroll"].includes(getComputedStyle(box).overflowX)) {
            const match = range.getBoundingClientRect();
            const view = box.getBoundingClientRect();

            if (match.left < view.left || match.right > view.right) {
                box.scrollLeft += match.left - view.left - view.width / 2;
            }

            return;
        }
    }
};

/**
 * Paints the matches in the diffs that are open, without touching a row (`highlight.ts`), again whenever rows come or go: a file opens, a hunk
 * unfolds, the diff goes side by side. Brings the current one into view once for each `visit`, as soon as its line is drawn.
 */
export const useDiffMarks = (container: HTMLElement | null, matches: ReadonlyArray<DiffMatch>, current: DiffMatch | undefined, visit: number): void => {
    const visited = useRef(0);
    const byFile = useMemo(() => {
        const groups = new Map<string, DiffMatch[]>();

        for (const match of matches) {
            const group = groups.get(match.key);

            if (group === undefined) {
                groups.set(match.key, [match]);
            } else {
                group.push(match);
            }
        }

        return groups;
    }, [matches]);

    useEffect(() => installHighlightStyles(DIFF_HIGHLIGHTS), []);

    useEffect(() => {
        if (container === null) {
            return undefined;
        }

        let frame = 0;
        const paint = (): void => {
            const ranges: Range[] = [];
            let currentRange: Range | undefined;

            for (const file of container.querySelectorAll<HTMLElement>("[data-review-file]")) {
                const own = byFile.get(file.dataset.fileKey ?? "");

                if (own === undefined) {
                    continue;
                }

                const rows = new Map<string, Element>();

                for (const row of file.querySelectorAll<HTMLElement>("[data-line-row], [data-file-line]")) {
                    rows.set(row.dataset.lineRow ?? lineOf({ at: null, line: Number(row.dataset.fileLine) }), row);
                }

                for (const match of own) {
                    const row = rows.get(lineOf(match));
                    const range = row && rangeOfMatch(row, match);

                    if (range !== undefined) {
                        ranges.push(range);
                    }

                    if (match === current) {
                        currentRange = range;
                    }
                }
            }

            setHighlights(ranges, currentRange, DIFF_HIGHLIGHTS);

            if (currentRange !== undefined && visited.current !== visit && !isInClosedPart(currentRange)) {
                const range = currentRange;

                visited.current = visit;
                showRange(range);
                // Blocks of a large diff get their real height only as they come into view.
                requestAnimationFrame(() => showRange(range));
            }
        };

        paint();

        const observer = new MutationObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(paint);
        });

        observer.observe(container, { attributeFilter: ["hidden"], attributes: true, childList: true, subtree: true });

        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
            clearHighlights(DIFF_HIGHLIGHTS);
        };
    }, [byFile, container, current, visit]);
};
